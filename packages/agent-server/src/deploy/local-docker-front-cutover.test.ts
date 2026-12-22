// Same-port managed redeploy behind a front. Deterministic Docker, control and front simulation; no daemon, no live
// traffic. The deploy orchestration, the record writers, the cutover reconcile and its front plan are the real ones.
// The simulated Docker refuses a second publish of a held host port and refuses exec into a stopped container.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { CONTAINER_STOP_TIMEOUT_S, projectServeCommand, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL, SERVE_CONTAINER_PORT } from "./dockerfile.js";
import { retargetFront } from "./front-proxy.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, frontEnvRevision, rollbackLocalDocker, runArgs, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { localDockerLogs, localDockerStatus } from "./local-docker-ops.js";
import { labelArgs, LABELS, LocalDeployError, localNames, localRecordGeneration, readLocalRecord, recordDirectory, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { createHash as ownerHash } from "node:crypto";
import { realpathSync as ownerRealpath } from "node:fs";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
/** The owner label a deployment's built image carries: the sha256 of the project's real path (local-images.ts buildLabels). */
const ownerOf = (project: string): string => ownerHash("sha256").update(ownerRealpath(project)).digest("hex");

const crash = vi.hoisted(() => ({ commit: false }));
vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(), relabelImage: vi.fn(async () => undefined),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => ownerOf(projectRoot)), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
// A deployer killed between the confirmed retarget and the commit: the commit throws once, as if the process died there.
vi.mock("./local-record.js", async (original) => {
  const actual = await original<typeof import("./local-record.js")>();
  return { ...actual, commitPendingCutover: (...args: Parameters<typeof actual.commitPendingCutover>) => {
    if (crash.commit) { crash.commit = false; throw new Error("simulated deployer crash before the commit"); }
    return actual.commitPendingCutover(...args);
  } };
});

const NAME = "fixture", PREFIX = "omega-deploy", NAMES = localNames(PREFIX, NAME), USER_PORT = 18461, OTHER_PORT = 18462;
const FRONT_STATE = `${NAMES.repository}-front-state`;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const ID_FORMAT = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
// The ownership proof's identity reads (local-docker-proof.ts).
const IMAGE_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const CONTAINER_IDENTITY = '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';
const VOLUME_FORMAT = '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}';
const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "" });
type Box = { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions; labels: Record<string, string>; port: number; front: boolean; state?: string;
  policy: string };
type Target = { generation: number; host: string; port: number };

let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let boxes: Map<string, Box>;
let networks: Set<string>;
let serial: number;
let target: Target | undefined;
// Volumes by name with their labels, and the front target each state volume holds (a front without one keeps it on tmpfs).
let volumes: Map<string, Record<string, string>>;
let stateTargets: Map<string, Target>;
let setInputs: Target[];
// What seed runs (a first front's target, written onto its state volume before the front starts) were given.
let seedInputs: Target[];
// Seed containers a failed or timed-out seed run left behind (id -> labels), and every `docker image inspect --format {{.Id}}` asked.
let seedLeftovers: Map<string, Record<string, string>>;
let imageIdCalls: string[];
let unhealthy: Set<number>;
let healthBases: string[];
let fetched: string[];
let hooks: { onSet?: (next: Target) => void; setReply?: "lost"; failRun?: number; setRefusals?: number; healthMisses?: number; corruptRead?: boolean;
  onFrontRun?: () => void; onFrontStart?: () => void; seedRefused?: boolean; seedLeaves?: boolean; logs?: string };

const ID = (n: number) => n.toString(16).padStart(64, "0");
const labelsOf = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
const published = (args: readonly string[]) => Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
const byRef = (ref: string) => [...boxes].find(([name, box]) => name === ref || box.id === ref);
const container = (revision: number) => boxes.get(NAMES.container(revision));
const front = () => boxes.get(NAMES.front);
const record = () => readLocalRecord(root, NAME)! as LocalDeploymentRecord;
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
// The front container's own run or create (a seed run of its control script is neither).
const frontMade = (args: readonly string[]) => ((args[0] === "run" && args.includes("--detach")) || args[0] === "create") && args.includes("--entrypoint");
const frontRuns = () => calls.filter(frontMade);
const revisionRuns = () => runs().filter(args => !args.includes("--entrypoint"));
const at = (match: (args: string[]) => boolean) => calls.findIndex(match);
const imageIdOf = (ref: string) => [...ref].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 0xffffffff, 7).toString(16).padStart(8, "0").repeat(8);
const isSet = (args: string[]) => args[0] === "exec" && args.at(-1) === "set";
const isSeed = (args: string[]) => args[0] === "run" && args.includes("--rm") && args.at(-1) === "set";
const controlVerb = (args: readonly string[]) => args[0] === "exec" && args.length === 10 ? args[8] : undefined;

function launch(extra: Partial<LocalDockerDeployOptions> = {}, front = true) {
  const generation = readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
  // The test seam: an internal managedRevision field, never a CLI flag.
  const managedRevision = { expectedAdmissionGeneration: generation, ...(front ? { frontCutover: true } : {}) } as NonNullable<LocalDockerDeployOptions["managedRevision"]>;
  return deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision, ...extra });
}

beforeEach(async () => {
  vi.clearAllMocks();
  // A fixed per-user local deploy key (no key file, no ledger): the records these deploys write carry a secrets MAC it verifies.
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64)); vi.stubEnv("OMEGA_HOME", "");
  crash.commit = false;
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "front-cutover-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake(); calls = []; boxes = new Map(); networks = new Set(); serial = 0; target = undefined; setInputs = []; seedInputs = []; seedLeftovers = new Map(); imageIdCalls = [];
  volumes = new Map(); stateTargets = new Map();
  unhealthy = new Set(); healthBases = []; fetched = []; hooks = {};
  vi.mocked(waitForHealth).mockReset().mockImplementation(async (base, options = {}) => {
    healthBases.push(base);
    if (options.revision !== undefined && unhealthy.has(options.revision)) throw new Error(`Revision ${options.revision} is unhealthy`);
    if ((hooks.healthMisses ?? 0) > 0) { hooks.healthMisses = hooks.healthMisses! - 1; throw new Error("One health probe missed"); }
    // Like the real server, a revision serves /health only once activated: a prepared candidate has no serving listener.
    const box = [...boxes.values()].find(item => item.running && !item.front && item.port === Number(new URL(base).port));
    // (An unmanaged container has no revision mode and serves as soon as it runs.)
    if (box !== undefined && box.args.includes("--revision-mode") && !control.active(box.id)) throw new Error("A prepared candidate does not serve before activation");
    return { status: "ok" } as never;
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    fetched.push(String(input));
    return String(input).endsWith("/health") ? Response.json({ status: "ok", worker: "ready" })
      : Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] });
  });
  docker = async (args, options = {}) => {
    calls.push([...args]);
    // A recorded revision image (a rollback checks its labels against the record); anything else is the runtime image.
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{json .Config.Labels}}")) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      return ok(JSON.stringify({ [LABELS.bundle]: item?.bundleSha256, [LABELS.revision]: String(revision), [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root) }));
    }
    // The ownership proof's identity read (local-docker-proof.ts): a recorded revision image's Docker Id beside the same labels.
    if (args[0] === "image" && args[1] === "inspect" && args.includes(IMAGE_IDENTITY)) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      if (item === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      return ok(JSON.stringify({ id: `sha256:${imageIdOf(args.at(-1)!)}`, labels: { [LABELS.bundle]: item.bundleSha256, [LABELS.revision]: String(revision),
        [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root) } }));
    }
    // An image's Id is its content, not its tag: a tag can be moved to another image between two commands.
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Id}}")) {
      imageIdCalls.push(args.at(-1)!);
      return ok(`sha256:${imageIdOf(args.at(-1)!)}`);
    }
    if (args[0] === "image" && args[1] === "inspect") return ok(JSON.stringify([{ Id: "runtime", Config: {
      Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }]));
    if (args[0] === "image") return ok();
    if (args[0] === "volume" && args[1] === "ls") return ok();
    if (args[0] === "volume" && args[1] === "inspect") {
      // The run store reads as present (as before); any other volume exists only once created.
      const labels = volumes.get(args.at(-1)!);
      if (labels === undefined && args.at(-1) !== NAMES.volume) return { code: 1, stdout: "", stderr: `Error: No such volume: ${args.at(-1)}` };
      return ok(JSON.stringify({ createdAt: "volume-created", labels: labels ?? {} }));
    }
    if (args[0] === "volume" && args[1] === "create") { if (!volumes.has(args.at(-1)!)) volumes.set(args.at(-1)!, labelsOf(args)); return ok(args.at(-1)); }
    if (args[0] === "volume" && args[1] === "rm") {
      // Like Docker, a volume a container still uses (running or not) is not removed.
      if ([...boxes.values()].some(box => box.state === args.at(-1))) return { code: 1, stdout: "", stderr: `Error response from daemon: remove ${args.at(-1)}: volume is in use` };
      volumes.delete(args.at(-1)!); stateTargets.delete(args.at(-1)!); return ok(args.at(-1));
    }
    if (args[0] === "volume") return ok(args.at(-1));
    if (args[0] === "network" && args[1] === "inspect") return networks.has(args.at(-1)!) ? ok("e".repeat(64)) : { code: 1, stdout: "", stderr: `No such network: ${args.at(-1)}` };
    if (args[0] === "network" && args[1] === "create") { networks.add(args.at(-1)!); return ok("e".repeat(64)); }
    // Containers by label, as Docker filters them: one `--filter label=k=v` per label, every one an exact match.
    if (args[0] === "container" && args[1] === "ls" && args.includes("label=org.omega.deploy.role=front-seed")) {
      const wanted = args.flatMap((arg, i) => args[i - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice(6).split(/=(.*)/s).slice(0, 2) as [string, string]] : []);
      return ok([...seedLeftovers].filter(([, labels]) => wanted.every(([key, value]) => labels[key] === value)).map(([id]) => id).join("\n"));
    }
    if (args[0] === "container" && args[1] === "ls") return ok([...boxes].map(([name, box]) => `${box.id} ${name}`).join("\n"));
    // A container's output (what `docker logs` reads), on stderr as a server's errors are.
    if (args[0] === "logs") return byRef(args.at(-1)!) === undefined ? { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` }
      : { code: 0, stdout: "", stderr: hooks.logs ?? "" };
    // A seed run of the front's control script writes onto the state volume it mounts, under the same generation fence.
    if (isSeed([...args])) {
      const state = args[args.indexOf("--volume") + 1]!.split(":")[0]!, next = JSON.parse(String(options.input)) as Target;
      seedInputs.push(next);
      if (hooks.seedLeaves === true) {
        // The run missed its deadline or failed with its container still alive: the seed's own, and another deployment's.
        const own = labelsOf(args), other = { ...own, [LABELS.name]: "someone-else" };
        seedLeftovers.set(ID(901), own); seedLeftovers.set(ID(902), other);
        return { code: 1, stdout: "", stderr: "seed failed" };
      }
      const held = stateTargets.get(state)?.generation ?? 0;
      if (hooks.seedRefused === true) { delete hooks.seedRefused; return ok(JSON.stringify({ ok: false, generation: held })); }
      if (next.generation > held) stateTargets.set(state, next);
      return ok(JSON.stringify({ ok: next.generation > held, generation: Math.max(next.generation, held) }));
    }
    // Like Docker, a created container takes no port until it starts, and a name in use is refused.
    if (args[0] === "create") {
      const name = args[args.indexOf("--name") + 1]!, labels = labelsOf(args);
      if (boxes.has(name)) return { code: 125, stdout: "", stderr: `Conflict. The container name "/${name}" is already in use.` };
      const id = ID(++serial), isFront = labels["org.omega.deploy.role"] === "front";
      const state = isFront && args.includes("--volume") ? args[args.indexOf("--volume") + 1]!.split(":")[0]! : undefined;
      const policy = args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no";
      boxes.set(name, { id, running: false, args, options: { ...options }, labels, port: published(args), front: isFront, policy, ...(state === undefined ? {} : { state }) });
      return ok(id);
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const name = args[args.indexOf("--name") + 1]!, labels = labelsOf(args), port = published(args);
      if (hooks.failRun !== undefined && labels[LABELS.revision] === String(hooks.failRun)) { delete hooks.failRun; return { code: 1, stdout: "", stderr: "scripted run failure" }; }
      if ([...boxes.values()].some(box => box.running && box.port === port)) return { code: 125, stdout: "", stderr: `Bind for 127.0.0.1:${port} failed: port is already allocated` };
      const id = ID(++serial), isFront = labels["org.omega.deploy.role"] === "front";
      const state = isFront && args.includes("--volume") ? args[args.indexOf("--volume") + 1]!.split(":")[0]! : undefined;
      const policy = args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no";
      boxes.set(name, { id, running: true, args, options: { ...options }, labels, port, front: isFront, policy, ...(state === undefined ? {} : { state }) });
      if (isFront) { target = state === undefined ? undefined : stateTargets.get(state); hooks.onFrontRun?.(); } else control.started(args, id, { ...options });
      return ok(id);
    }
    const found = byRef(args.at(-1)!) ?? (args[0] === "exec" ? byRef(args[args[1] === "-i" ? 4 : 1]!) : undefined);
    if (args[0] === "exec") {
      if (!found || !found[1].running) return { code: 1, stdout: "", stderr: "container is not running" };
      if (!found[1].front) return control.exec(args, options);
      if (args.at(-1) === "set") {
        const next = JSON.parse(String(options.input)) as Target;
        setInputs.push(next);
        hooks.onSet?.(next);
        // A refused write (the front answers, but does not take the target): nothing is applied.
        if ((hooks.setRefusals ?? 0) > 0) {
          hooks.setRefusals = hooks.setRefusals! - 1;
          return ok(JSON.stringify({ ok: false, generation: target?.generation ?? 0 }));
        }
        const accepted = next.generation > (target?.generation ?? 0);
        if (accepted) { target = next; if (found[1].state !== undefined) stateTargets.set(found[1].state, next); }
        if (hooks.setReply === "lost") { delete hooks.setReply; return { code: 1, stdout: "", stderr: "exec ack lost" }; }
        return ok(JSON.stringify({ ok: accepted, generation: accepted ? next.generation : target?.generation ?? 0 }));
      }
      if (hooks.corruptRead === true) return ok("{\"generation\":");
      return ok(target === undefined ? "{}" : JSON.stringify(target));
    }
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `No such container: ${args.at(-1)}` };
      const box = found[1], format = args[args.indexOf("--format") + 1]!;
      if (format === ID_FORMAT) return ok(JSON.stringify({ id: box.id, labels: box.labels }));
      // The ownership proof's container read (local-docker-proof.ts): `.Image` is the Id of the revision image the container runs.
      if (format === CONTAINER_IDENTITY) return ok(JSON.stringify({ id: box.id, image: box.labels[LABELS.revision] === undefined ? null
        : `sha256:${imageIdOf(NAMES.image(Number(box.labels[LABELS.revision])))}`, labels: box.labels }));
      if (format.includes("json .State")) return ok(JSON.stringify({ Running: box.running, Status: box.running ? "running" : "exited",
        ExitCode: 0, FinishedAt: box.running ? "0001-01-01T00:00:00Z" : "2026-11-20T00:00:00Z" }));
      if (format.includes("RestartPolicy")) return ok(box.policy);
      if (format.includes("json .Config.Env")) return ok("[]");
      if (format.includes(".State.Status")) return ok(box.running ? "running" : "exited");
      return ok(String(box.running));
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "start" && found) {
      // A front's start publishes its port: refused while another running container holds it.
      if (found[1].front && [...boxes.values()].some(box => box.running && box !== found[1] && box.port === found[1].port)) {
        return { code: 1, stdout: "", stderr: `Bind for 127.0.0.1:${found[1].port} failed: port is already allocated` };
      }
      found[1].running = true;
      // A front started again serves what its state volume holds (tmpfs comes back empty).
      if (found[1].front) { target = found[1].state === undefined ? undefined : stateTargets.get(found[1].state); hooks.onFrontStart?.(); }
      else control.started(found[1].args, found[1].id, found[1].options);
    }
    if (args[0] === "update" && found && args.includes("--restart")) found[1].policy = args[args.indexOf("--restart") + 1]!;
    if (args[0] === "rm" && seedLeftovers.has(args.at(-1)!)) seedLeftovers.delete(args.at(-1)!);
    if (args[0] === "rm" && found) boxes.delete(found[0]);
    if (args[0] === "rename" && found) { boxes.delete(found[0]); boxes.set(args[2]!, found[1]); }
    return ok();
  };
  docker = loopbackGateFake(docker);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

/** Docker restarts the front container: its tmpfs comes back empty, its state volume (when it mounts one) does not. */
function restartFront() {
  const box = front()!;
  target = box.state === undefined ? undefined : stateTargets.get(box.state);
}

/** A container's process dies: under a restart policy Docker brings the same id back as a new incarnation, else it stays exited. */
function die(box: Box) {
  if (box.policy === "no") { box.running = false; return; }
  try { control.restart(box.id); } catch { /* the restarted boot stays prepared (the admission names another revision) */ }
}

/** r1 front-less, then r2's first front left unconfirmed after three refused retargets (the candidate and the reservation kept). */
async function firstFrontKept() {
  await launch();
  hooks.seedRefused = true; // the front's target was not written before the hand-off: it starts empty
  hooks.setRefusals = 3;
  await expect(launch()).rejects.toThrow(/is not serving/);
}

/** r1 front-less (the first managed boot), then r2 through the first-front migration. */
async function twoRevisions() {
  await launch();
  await launch();
}

describe("same-port managed redeploy behind a front", () => {
  it("first-front migration: the old container releases the user's port only after the candidate is active and healthy, then the front takes it", async () => {
    await launch();
    expect(record().front).toBeUndefined();
    calls.length = 0;
    const deployed = await launch();
    const candidate = container(2)!, frontBox = front();
    expect(frontBox).toBeDefined();
    expect(frontRuns()).toHaveLength(1);
    expect(frontRuns()[0]).toEqual(expect.arrayContaining(["--publish", `127.0.0.1:${USER_PORT}:${SERVE_CONTAINER_PORT}`, "--network", NAMES.network]));
    expect(candidate.port).not.toBe(USER_PORT);
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--network", NAMES.network, "--publish", `127.0.0.1:${candidate.port}:${SERVE_CONTAINER_PORT}`]));
    const activated = at(args => controlVerb(args) === "activate"), oldStopped = at(args => args[0] === "stop" && args.at(-1) === ID(1));
    // The front takes the port when it starts: its own run, or the start of the container made for it.
    const frontStarted = at(args => (args[0] === "run" && frontMade(args)) || (args[0] === "start" && args.at(-1) === frontBox?.id));
    expect(activated).toBeGreaterThanOrEqual(0);
    expect(activated).toBeLessThan(oldStopped);
    expect(oldStopped).toBeLessThan(frontStarted);
    expect(healthBases).toContain(`http://127.0.0.1:${candidate.port}`);
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 2, port: USER_PORT, front: { containerId: frontBox!.id, network: NAMES.network, generation: 1, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
    expect(record().revisions.find(item => item.revision === 2)).toMatchObject({ status: "live", port: candidate.port });
    expect(container(1)).toBeUndefined();
    expect(deployed).toMatchObject({ revision: 2, port: USER_PORT, url: `http://127.0.0.1:${USER_PORT}`, studioUrl: `http://127.0.0.1:${USER_PORT}/` });
  });

  it("each deploy prints one Stopping line per revision it stops, and the candidate's health check names a private port, not its number", async () => {
    await launch();
    const lines: string[] = [];
    await launch({ log: (line) => lines.push(line) });
    const candidatePort = container(2)!.port;
    expect(candidatePort).not.toBe(USER_PORT);
    expect(lines.filter((line) => line.startsWith("Stopping")), "first front").toEqual([
      `Stopping revision 1 (it drains: in-flight runs get ${CONTAINER_STOP_TIMEOUT_S} s); its port ${USER_PORT} moves to ${NAMES.front}, a small proxy that keeps the URL while revisions change`]);
    expect(lines.filter((line) => line.includes(String(candidatePort))), "first front").toEqual([]);
    expect(lines).toContain(`Started ${NAMES.container(2)}; checking revision 2 on a private port before it takes traffic`);
    lines.length = 0;
    await launch({ log: (line) => lines.push(line) });
    expect(lines.filter((line) => line.startsWith("Stopping")), "behind the front").toEqual([`Stopping retired revision 2 (drains up to ${CONTAINER_STOP_TIMEOUT_S} s)`]);
    expect(lines.filter((line) => line.includes(String(container(3)!.port))), "behind the front").toEqual([]);
  });

  it("a first front is created with the candidate's target before the old revision stops: after the stop only its start runs, and it serves from its first connection", async () => {
    await launch();
    calls.length = 0;
    let served: Target | undefined | null = null;
    hooks.onFrontStart = () => { served = target; };
    await launch();
    const frontBox = front()!, wanted = { generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT };
    const seeded = at(isSeed), created = at(args => args[0] === "create" && frontMade(args)), oldStopped = at(args => args[0] === "stop" && args.at(-1) === ID(1));
    // The seed runs the front's control script on the front-state volume only: no network, no port, removed on exit.
    expect(seedInputs).toEqual([wanted]);
    expect(calls[seeded]).toEqual(expect.arrayContaining(["--rm", "--network", "none", "--volume", `${FRONT_STATE}:/front-state`, "--cap-drop", "ALL"]));
    expect(calls[seeded]).not.toContain("--publish");
    expect(seeded).toBeGreaterThan(at(args => controlVerb(args) === "activate"));
    expect(seeded).toBeLessThan(created);
    expect(calls[created]).toEqual(expect.arrayContaining(["--publish", `127.0.0.1:${USER_PORT}:${SERVE_CONTAINER_PORT}`, "--volume", `${FRONT_STATE}:/front-state`]));
    expect(created).toBeLessThan(oldStopped);
    // Between the old revision's exit and the front serving, Docker runs one command: the start of the container made for it.
    expect(calls[oldStopped + 1]).toEqual(["start", frontBox.id]);
    expect(served).toEqual(wanted);
    expect(setInputs).toEqual([]);
    expect(calls.filter(args => args[0] === "run" && frontMade(args))).toEqual([]);
    expect(target).toEqual(wanted);
    expect(record()).toMatchObject({ current: 2, port: USER_PORT, front: { containerId: frontBox.id, network: NAMES.network, generation: 1, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
  });

  it("a first front's image is resolved to its Id once, and that Id runs the seed and the front", async () => {
    await launch();
    calls.length = 0; imageIdCalls = [];
    await launch();
    const id = `sha256:${imageIdOf(NAMES.image(2))}`, seed = calls.find(isSeed)!, created = calls.find(args => args[0] === "create" && frontMade(args))!;
    expect(imageIdCalls).toEqual([NAMES.image(2)]);
    expect(seed.at(-4)).toBe(id);
    expect(created.at(-3)).toBe(id);
    expect(front()?.args.at(-3)).toBe(id);
  });

  it("a first front without a confirmed seed is run from the same resolved Id", async () => {
    await launch();
    calls.length = 0; imageIdCalls = [];
    hooks.seedRefused = true;
    await launch();
    const id = `sha256:${imageIdOf(NAMES.image(2))}`;
    expect(imageIdCalls).toEqual([NAMES.image(2)]);
    expect(frontRuns()).toHaveLength(1);
    expect(frontRuns()[0]!.at(-3)).toBe(id);
    expect(calls.find(isSeed)!.at(-4)).toBe(id);
  });

  it("a seed that fails leaves no seed container of this deployment, and no other deployment's is touched", async () => {
    await launch();
    calls.length = 0;
    hooks.seedLeaves = true;
    await launch();
    const listed = calls.find(args => args[0] === "container" && args[1] === "ls" && args.includes("label=org.omega.deploy.role=front-seed"))!;
    expect(listed).toBeDefined();
    // One filter per label, exact values: the seed role and this deployment's prefix and name.
    expect(listed.filter((arg, i) => listed[i - 1] === "--filter").sort()).toEqual(
      ["label=org.omega.deploy.role=front-seed", `label=${LABELS.prefix}=${PREFIX}`, `label=${LABELS.name}=${NAME}`, `label=${LABELS.owner}=${ownerOf(root)}`].sort());
    expect(listed.filter(arg => arg === "--filter")).toHaveLength(4);
    expect(calls.filter(args => args[0] === "rm")).toContainEqual(["rm", "--force", ID(901)]);
    expect(calls).not.toContainEqual(["rm", "--force", ID(902)]);
    expect([...seedLeftovers.keys()]).toEqual([ID(902)]);
    // The front still comes up: with its target written after it starts.
    expect(record()).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
  });

  it("a seed that is confirmed removes nothing", async () => {
    await launch();
    calls.length = 0;
    await launch();
    expect(calls.filter(args => args[0] === "container" && args[1] === "ls" && args.includes("label=org.omega.deploy.role=front-seed"))).toEqual([]);
  });

  it("a first front whose seed is not confirmed starts empty and gets its target after it starts", async () => {
    await launch();
    hooks.seedRefused = true;
    await launch();
    expect(calls.filter(args => args[0] === "create")).toEqual([]);
    expect(frontRuns()).toHaveLength(1);
    expect(setInputs).toEqual([{ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT }]);
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 2, front: { containerId: front()!.id, generation: 1, targetRevision: 2 } });
  });

  it("a first front that an interrupted deploy created and never started is removed, and the next first front takes the port", async () => {
    await launch();
    volumes.set(FRONT_STATE, labelsOf(labelArgs(PREFIX, NAME, { [LABELS.owner]: ownerOf(root) })));
    stateTargets.set(FRONT_STATE, { generation: 1, host: NAMES.container(5), port: SERVE_CONTAINER_PORT });
    const idle = ID(99);
    boxes.set(NAMES.front, { id: idle, running: false, args: [], options: {}, labels: { "org.omega.deploy.role": "front" }, port: USER_PORT, front: true,
      policy: "unless-stopped", state: FRONT_STATE });
    await expect(launch()).resolves.toMatchObject({ revision: 2, port: USER_PORT });
    expect(calls).toContainEqual(["rm", "--force", idle]);
    expect(front()?.id).not.toBe(idle);
    expect(front()?.running).toBe(true);
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
  });

  it("a first-front cutover that fails before the old revision stops removes the front it created, and the old revision keeps the port", async () => {
    await launch();
    const log = (line: string) => { if (line.startsWith("Stopping revision 1 ")) throw new Error("simulated failure before the hand-off"); };
    await expect(launch({ log })).rejects.toThrow(/did not take over/);
    expect(front()).toBeUndefined();
    expect(container(1)?.running).toBe(true);
    expect(container(1)?.port).toBe(USER_PORT);
    expect(record()).toMatchObject({ current: 1 });
    expect(record().front).toBeUndefined();
    expect(record().pendingCutover).toBeUndefined();
    await launch();
    expect(record()).toMatchObject({ current: 3, front: { generation: 1, targetRevision: 3 } });
    expect(target).toEqual({ generation: 1, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
  });

  it("same-port success: the old revision serves until the retarget, and one target serves after", async () => {
    await twoRevisions();
    calls.length = 0;
    let oldRunningAtRetarget: boolean | undefined;
    hooks.onSet = () => { oldRunningAtRetarget = container(2)?.running; };
    await launch();
    expect(oldRunningAtRetarget).toBe(true);
    expect(at(args => args[0] === "stop" && args.at(-1) === ID(2))).toBeGreaterThan(at(isSet));
    expect(frontRuns()).toHaveLength(0);
    expect(setInputs.at(-1)).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
    expect([...boxes.keys()].sort()).toEqual([NAMES.container(3), NAMES.front].sort());
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 2, targetRevision: 3 } });
    expect(record().pendingCutover).toBeUndefined();
  });

  it("the candidate fails health: the old revision and the front's target are untouched", async () => {
    await twoRevisions();
    const before = { ...record().front! };
    calls.length = 0; setInputs = [];
    unhealthy.add(3);
    await expect(launch()).rejects.toThrow(/Revision 2 still serves/);
    expect(setInputs).toEqual([]);
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(calls.some(args => (args[0] === "stop" || args[0] === "rm") && args.includes(ID(2)))).toBe(false);
    expect(container(2)?.running).toBe(true);
    expect(container(3)).toBeUndefined();
    expect(record()).toMatchObject({ current: 2, port: USER_PORT, front: before });
    expect(record().pendingCutover).toBeUndefined();
    expect(record().managed?.containerId).toBe(container(2)!.id);
    expect(record().revisions.find(item => item.revision === 3)?.status).toBe("failed");
  });

  it("the retarget fails: the old target is restored above every generation the cutover named", async () => {
    await twoRevisions();
    hooks.setReply = "lost"; // the new target lands but its acknowledgement is lost
    await expect(launch()).rejects.toThrow(/Revision 2 still serves/);
    expect(target).toEqual({ generation: 3, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 2, front: { generation: 3, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
    expect(container(2)?.running).toBe(true);
    expect(container(3)).toBeUndefined();
  });

  it("a crash between the retarget and the old revision's stop recovers to one target through reconcile with the real observation", async () => {
    await twoRevisions();
    crash.commit = true;
    await expect(launch()).rejects.toThrow(/reconciliation/);
    expect(record().pendingCutover).toMatchObject({ phase: "retargeted", frontTarget: { fromGeneration: 1, toGeneration: 2, fromRevision: 2, toRevision: 3 } });
    expect(target).toMatchObject({ generation: 2, host: NAMES.container(3) });
    expect(container(2)?.running).toBe(true);
    calls.length = 0;
    await launch();
    // Recovery read the front's own target and stopped the old revision before anything of revision 4 ran.
    expect(calls.some(args => args[0] === "exec" && !args.includes("set") && args[1] === front()!.id)).toBe(true);
    expect(at(args => args[0] === "stop" && args.at(-1) === ID(2))).toBeLessThan(at(args => args[0] === "run" && labelsOf(args)[LABELS.revision] === "4"));
    // Revision 3 was committed by the recovery (a never-committed candidate stays "failed"), then replaced by revision 4.
    expect(record().revisions.find(item => item.revision === 3)?.status).toBe("replaced");
    expect(target).toEqual({ generation: 3, host: NAMES.container(4), port: SERVE_CONTAINER_PORT });
    expect([...boxes.keys()].sort()).toEqual([NAMES.container(4), NAMES.front].sort());
    expect(record()).toMatchObject({ current: 4, front: { generation: 3, targetRevision: 4 } });
    expect(record().pendingCutover).toBeUndefined();
  });

  it("the run-store volume is reused by every revision and never mounted into the front", async () => {
    await twoRevisions();
    await launch();
    expect(revisionRuns()).toHaveLength(3);
    for (const args of revisionRuns()) expect(args[args.indexOf("--volume") + 1]).toBe(`${NAMES.volume}:/data`);
    expect(frontRuns()).toHaveLength(1);
    // The front mounts only its own state volume, never the run store.
    expect(frontRuns()[0]!.filter(arg => arg === "--volume")).toHaveLength(1);
    expect(frontRuns()[0]).not.toContain(`${NAMES.volume}:/data`);
    expect(new Set(calls.filter(args => args[0] === "volume" && args[1] === "create").map(args => args.at(-1)))).toEqual(new Set([NAMES.volume, FRONT_STATE]));
    expect(record().volume).toBe(NAMES.volume);
  });

  it("the front run mounts the deployment's front-state volume, created with the deployment's labels", async () => {
    await twoRevisions();
    expect(frontRuns()[0]).toEqual(expect.arrayContaining(["--volume", `${FRONT_STATE}:/front-state`]));
    const created = at(args => args[0] === "volume" && args[1] === "create" && args.at(-1) === FRONT_STATE);
    expect(calls[created]).toEqual(["volume", "create", ...labelArgs(PREFIX, NAME, { [LABELS.owner]: ownerOf(root) }), FRONT_STATE]);
    expect(created).toBeLessThan(at(frontMade));
  });

  it("a front that Docker restarts serves the last target with no deploy, and still refuses a write at or below its generation", async () => {
    await twoRevisions();
    calls.length = 0;
    restartFront(); // a host reboot or a front crash: --restart unless-stopped brings the same container back
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(calls).toEqual([]);
    await expect(retargetFront(docker, front()!.id, { generation: 1, host: NAMES.container(9), port: SERVE_CONTAINER_PORT })).rejects.toThrow();
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    await launch();
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
  });

  it("a first front starts from a fresh state volume: a generation an earlier front stored never fences it", async () => {
    volumes.set(FRONT_STATE, labelsOf(labelArgs(PREFIX, NAME, { [LABELS.owner]: ownerOf(root) })));
    stateTargets.set(FRONT_STATE, { generation: 7, host: NAMES.container(9), port: SERVE_CONTAINER_PORT });
    await launch();
    calls.length = 0;
    await launch();
    const removed = at(args => args[0] === "volume" && args[1] === "rm" && args.at(-1) === FRONT_STATE);
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(removed).toBeLessThan(at(frontMade));
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record().front).toMatchObject({ generation: 1, targetRevision: 2 });
  });

  it("a front-state volume another owner holds is refused before any candidate starts", async () => {
    volumes.set(FRONT_STATE, labelsOf(labelArgs(PREFIX, NAME, { [LABELS.owner]: "another-root" })));
    await launch();
    calls.length = 0;
    await expect(launch()).rejects.toThrow(/front-state/);
    expect(runs()).toEqual([]);
    expect(container(1)?.running).toBe(true);
    expect(record()).toMatchObject({ current: 1 });
    expect(record().front).toBeUndefined();
  });

  it("the front generation increases by one with every cutover, on the front and in the record", async () => {
    await launch();
    const generations: number[] = [], records: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      await launch();
      generations.push(record().front?.generation ?? -1);
      records.push(record().generation ?? -1);
    }
    expect(generations).toEqual([1, 2, 3]);
    // Every target written, the first front's seed included.
    const written = [...seedInputs, ...setInputs];
    expect(written.map(input => input.generation)).toEqual([1, 2, 3]);
    expect(written.map(input => input.host)).toEqual([2, 3, 4].map(n => NAMES.container(n)));
    expect(records[0]! < records[1]! && records[1]! < records[2]!).toBe(true);
  });

  it("a front-less same-port managed redeploy makes exactly the Docker calls it made before fronts", async () => {
    await launch({}, false);
    calls.length = 0;
    await launch({}, false);
    const R1 = NAMES.container(1), R2 = NAMES.container(2), owner = `${LABELS.owner}=${ownerOf(root)}`;
    const run = ["run", "--label", owner, "--detach", "--name", R2, ...labelArgs(PREFIX, NAME, { [LABELS.revision]: "2" }),
      "--restart", "unless-stopped", "--stop-timeout", String(CONTAINER_STOP_TIMEOUT_S), "--publish", `127.0.0.1:${USER_PORT}:${SERVE_CONTAINER_PORT}`,
      // A managed revision carries the digest of the code it runs (revision-digest.ts), as env before the secret names.
      // (Plus the revision's own stamp, which every revision's run now states: a relabelled image still boots as its revision.)
      "--volume", `${NAMES.volume}:/data`, "--env", "OMEGA_SERVE_TOKEN", "--env", "OMEGA_DEPLOY_REVISION=2",
      "--env", expect.stringMatching(/^OMEGA_DEPLOY_REVISION_DIGEST=sha256:[0-9a-f]{64}$/),
      "--env", "OMEGA_REVISION_CONTROL_DIGEST", "--env", `OMEGA_DEPLOY_PUBLIC_ORIGIN=http://127.0.0.1:${USER_PORT}`, NAMES.image(2),
      ...projectServeCommand(true), "--revision-mode", "bootstrap", "--revision-control-port", "8791", "--revision-admission-generation", "1"];
    expect(calls).toEqual([
      ["container", "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", ID(1)],
      ["container", "inspect", "--format", ID_FORMAT, R1],
      // The plain-deploy check that the record-named live container is this deployment's (refuseForeignLiveContainer), before anything is built or stopped.
      ["container", "inspect", "--format", ID_FORMAT, R1],
      ["container", "inspect", "--format", "{{.State.Running}}", R1],
      ["exec", "-i", "-u", "0", ID(1), "node", "-e", expect.any(String), "state", "8791"],
      // the runtime's own stop (a token or Studio stop) is read through the status/start gate, so a redeploy carries it.
      ["container", "inspect", "--format", ID_FORMAT, ID(1)],
      // once that gate passes (its own reads are answered by loopbackGateFake and not logged), the stop is read first on the
      // revision control endpoint with the control-only credential, so a project auth policy that refuses a bearer-only serve request does not hide it.
      ["exec", "-i", "-u", "0", ID(1), "node", "-e", expect.any(String), "stop-state", "8791"],
      ["container", "ls", "--all", "--no-trunc", "--filter", `label=${LABELS.prefix}=${PREFIX}`, "--filter", `label=${LABELS.name}=${NAME}`, "--format", "{{.ID}} {{.Names}}"],
      ["volume", "inspect", "--format", VOLUME_FORMAT, NAMES.volume],
      ["image", "inspect", expect.any(String)],
      ["volume", "create", ...labelArgs(PREFIX, NAME, { [LABELS.owner]: ownerOf(root) }), NAMES.volume],
      ["volume", "inspect", "--format", VOLUME_FORMAT, NAMES.volume],
      ["container", "inspect", "--format", ID_FORMAT, R1],
      ["container", "inspect", "--format", "{{.State.Running}}", R1],
      ["stop", "--time", String(CONTAINER_STOP_TIMEOUT_S), R1],
      run,
      ["exec", "-i", "-u", "0", ID(2), "node", "-e", expect.any(String), "state", "8791"],
      ["rm", "--force", ID(1)],
      ["image", "ls", NAMES.repository, "--format", "{{.Repository}}:{{.Tag}}"]
    ]);
    expect(record().front).toBeUndefined();
    expect(networks.size).toBe(0);
  });

  it("the same-port front path drives the candidate's activation exactly as the different-port path does", async () => {
    // Different-port reference (no front): r1 on USER_PORT, r2 on OTHER_PORT.
    await launch({}, false);
    calls.length = 0;
    await launch({ port: OTHER_PORT }, false);
    const reference = calls, referenceRun = revisionRuns()[0]!;
    // Same-port front path, from a fresh deployment.
    calls = [];
    await rm(path.join(root, ".omega"), { recursive: true, force: true });
    boxes.clear(); control = controlExecFake(); serial = 0;
    await launch();
    calls = [];
    await launch();
    const candidateId = container(2)!.id, frontRun = revisionRuns()[0]!;
    const toCandidate = (list: string[][], id: string) => list.filter(args => args.includes(id) && args[0] === "exec").map(args => controlVerb(args));
    expect(toCandidate(calls, candidateId)).toEqual(toCandidate(reference, ID(2)));
    expect(toCandidate(calls, candidateId).slice(0, 2)).toEqual(["ready", "activate"]);
    // The candidate boots in the same read-only preparation mode at the same admission generation: same serve command line.
    const serve = (args: string[]) => args.slice(args.indexOf(NAMES.image(2)));
    expect(serve(frontRun)).toEqual(serve(referenceRun));
    expect(serve(frontRun)).toEqual(expect.arrayContaining(["--revision-mode", "candidate"]));
    // Nothing but the control endpoint touches the candidate between its run and its activation.
    const between = (list: string[][], id: string) => {
      const started = list.findIndex(args => args[0] === "run" && !args.includes("--entrypoint") && labelsOf(args)[LABELS.revision] === "2");
      const activated = list.findIndex(args => args.includes(id) && controlVerb(args) === "activate");
      return list.slice(started + 1, activated).filter(args => args.includes(id)).map(args => controlVerb(args) ?? args.slice(0, 2).join(" "));
    };
    expect(between(calls, candidateId)).toEqual(between(reference, ID(2)));
  });

  it("a deployment behind a front refuses a different port and a deploy without managed authority before any container starts", async () => {
    await twoRevisions();
    calls.length = 0;
    await expect(launch({ port: OTHER_PORT })).rejects.toThrow(/behind a front/);
    await expect(deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0 })).rejects.toThrow(/behind a front/);
    expect(runs()).toEqual([]);
    expect(record()).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
  });

  it("a candidate that never starts leaves the deployment's front on the record", async () => {
    await twoRevisions();
    const before = { ...record().front! };
    hooks.failRun = 3;
    await expect(launch()).rejects.toThrow();
    expect(record()).toMatchObject({ current: 2, front: before });
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(container(2)?.running).toBe(true);
  });

  it("a first-front retarget refused once succeeds on its second attempt, at the same generation, in the same deploy", async () => {
    await launch();
    hooks.seedRefused = true; // the front starts empty, so its first target is written after it starts
    hooks.setRefusals = 1;
    const started = Date.now();
    await launch();
    expect(Date.now() - started).toBeGreaterThanOrEqual(900); // one backoff of about a second
    expect(setInputs).toEqual([1, 1].map(generation => ({ generation, host: NAMES.container(2), port: SERVE_CONTAINER_PORT })));
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
  }, 15_000);

  it("a first-front retarget whose acknowledgement is lost is confirmed by reading the front back, not written twice", async () => {
    await launch();
    hooks.seedRefused = true; // the front starts empty, so its first target is written after it starts
    hooks.setReply = "lost"; // the first target lands but its acknowledgement is lost
    await launch();
    expect(setInputs).toHaveLength(1);
    expect(record()).toMatchObject({ current: 2, front: { generation: 1, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
  }, 15_000);

  it("a first-front retarget that fails three times says the port is not serving and names the command that finishes it; the next deploy finishes the cutover", async () => {
    await launch();
    hooks.seedRefused = true; // the front starts empty, so its first target is written after it starts
    hooks.setRefusals = 3;
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure instanceof Error ? failure.message : failure).toBe(`Revision 2 of ${NAME} is active, but port ${USER_PORT} is not serving: the deployment's front ` +
      `did not confirm revision 2 as its target, and revision 1 has stopped. Finish the cutover with: omega deploy --local-docker --name ${NAME} ` +
      "(run it in this project; it completes the front, then deploys).");
    expect(setInputs).toHaveLength(3);
    expect(setInputs.every(input => input.generation === 1)).toBe(true);
    // The old container already released the user's port and the candidate holds authority: nothing is torn down.
    expect(container(1)?.running).toBe(false);
    expect(container(2)?.running).toBe(true);
    expect(front()?.running).toBe(true);
    expect(record().pendingCutover).toMatchObject({ frontTarget: { fromGeneration: 0, toGeneration: 1, fromRevision: 1, toRevision: 2 } });
    expect(target).toBeUndefined();
    const candidatePort = container(2)!.port;
    await launch();
    expect(record().revisions.find(item => item.revision === 2)).toMatchObject({ status: "replaced", port: candidatePort });
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 2, targetRevision: 3 } });
    expect(record().pendingCutover).toBeUndefined();
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
    expect([...boxes.keys()].sort()).toEqual([NAMES.container(3), NAMES.front].sort());
  }, 15_000);

  it("a reservation whose candidate was never activated is released by the next deploy, without activating it, with the old target settled", async () => {
    await twoRevisions();
    const never = ID(4); // r1, r2, the front, then revision 3's candidate
    let refused = false;
    control.hooks.activate = async (id) => { if (id === never && !refused) { refused = true; throw new Error("deployer gone before activation"); } };
    await expect(launch()).rejects.toThrow(/reconciliation/);
    expect(record().pendingCutover).toMatchObject({ phase: "reserved", candidateContainerId: never, frontTarget: { fromGeneration: 1, toGeneration: 2 } });
    expect(control.active(never)).toBe(false);
    calls.length = 0;
    await launch();
    expect(calls.filter(args => args.includes(never) && controlVerb(args) === "activate")).toEqual([]);
    expect(boxes.has(NAMES.container(3))).toBe(false);
    expect(record().revisions.find(item => item.revision === 3)?.status).toBe("failed");
    expect(record()).toMatchObject({ current: 4, front: { generation: 2, targetRevision: 4 } });
    expect(record().pendingCutover).toBeUndefined();
    expect([...seedInputs, ...setInputs].map(input => input.generation)).toEqual([1, 2]);
    expect(target).toEqual({ generation: 2, host: NAMES.container(4), port: SERVE_CONTAINER_PORT });
  });

  it("recovery with the old revision stopped and one missed health probe never stops the only boot that holds authority; a later deploy finishes", async () => {
    await firstFrontKept();
    hooks.healthMisses = 1; // the observation's probe of revision 2 misses once
    calls.length = 0;
    await expect(launch()).rejects.toThrow(/is not serving/);
    expect(calls.some(args => args[0] === "stop" && args.includes(ID(2)))).toBe(false);
    expect(container(2)?.running).toBe(true);
    expect(record().pendingCutover).toBeDefined();
    await launch();
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
    expect(record().pendingCutover).toBeUndefined();
  }, 20_000);

  it("a cutover that fails after activation while the previous revision is not running keeps the candidate, the reservation and the front", async () => {
    await twoRevisions(); // r1, r2, the front, then revision 3's candidate
    const before = { ...record().front! };
    control.hooks.afterActivate = async () => { container(2)!.running = false; }; // revision 2 dies as revision 3 takes authority
    unhealthy.add(3);
    calls.length = 0;
    await expect(launch()).rejects.toThrow(/is not serving/);
    expect(calls.some(args => args[0] === "stop" && args.includes(ID(4)))).toBe(false);
    expect(container(3)?.running).toBe(true);
    expect(record().pendingCutover).toMatchObject({ frontTarget: { fromGeneration: 1, toGeneration: 2 } });
    expect(record().front).toEqual(before);
    unhealthy.delete(3);
    control.hooks.afterActivate = async () => {};
    await launch();
    expect(record()).toMatchObject({ current: 4, front: { generation: 3, targetRevision: 4 } });
  });

  it("a first-front candidate that exits during the hand-off comes back under its restart policy, and the next deploy brings the port back", async () => {
    await launch();
    hooks.seedRefused = true; // the front starts empty, so its first target is written after it starts
    hooks.setRefusals = 3;
    hooks.onFrontRun = () => die(container(2)!); // the candidate dies as the front takes the user's port
    await expect(launch()).rejects.toThrow(/is not serving/);
    delete hooks.onFrontRun;
    expect(container(2)?.running).toBe(true);
    await launch();
    expect(record().revisions.find(item => item.revision === 2)?.status).toBe("replaced");
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
  }, 20_000);

  it("a cutover behind a stopped front starts it again, serving the live revision, before the candidate is activated", async () => {
    await twoRevisions();
    front()!.running = false;
    calls.length = 0;
    await launch();
    const started = at(args => args[0] === "start" && args.at(-1) === front()!.id);
    expect(started).toBeGreaterThanOrEqual(0);
    expect(started).toBeLessThan(at(args => controlVerb(args) === "activate"));
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
  });

  it("a front whose stored target cannot be read fails recovery with a line that names the recovery, not a bare unknown", async () => {
    await twoRevisions();
    crash.commit = true;
    await expect(launch()).rejects.toThrow(/reconciliation/);
    hooks.corruptRead = true;
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toContain(`docker volume rm ${FRONT_STATE}`);
    expect(message).toContain(`docker rm --force ${front()!.id}`);
    expect(message).not.toContain("reconcile its endpoint");
    expect(container(3)?.running).toBe(true);
  });

  it("a retarget accepted on read-back at a higher held generation settles with the generation the front holds", async () => {
    await firstFrontKept();
    // The stopped front's state volume already holds revision 2 at a generation above the plan's.
    stateTargets.set(FRONT_STATE, { generation: 5, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    front()!.running = false;
    await launch();
    expect(record()).toMatchObject({ current: 3, front: { generation: 6, targetRevision: 3 } });
    expect(target).toEqual({ generation: 6, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
  }, 20_000);

  it("recovery never stops the candidate while a running previous revision cannot take authority back (it came back as another incarnation)", async () => {
    await firstFrontKept();
    // Revision 1's container runs again, but as a new incarnation that stays prepared: the admission row names revision 2.
    const old = control.boots.get(ID(1))!;
    old.runtime = { ...old.runtime, runtimeId: `${old.runtime.runtimeId}-again`, incarnation: "boot-again" };
    old.reply = { phase: "prepared", protocol: 1, runtime: old.runtime };
    container(1)!.running = true;
    hooks.healthMisses = 1;
    calls.length = 0;
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    // Its container runs, so nothing claims the port is not serving: only that revision 1 could not be confirmed.
    expect(failure instanceof Error ? failure.message : failure).toBe(`Pending cutover: revision 2 of ${NAME} holds authority but did not answer ` +
      `its health check, and Omega could not confirm revision 1 can take authority back: its container runs, but its control endpoint did not ` +
      `answer as the active revision. Both were left running. Once revision 2 answers (docker logs ${ID(2)}), finish the cutover with: ` +
      `omega deploy --local-docker --name ${NAME}.`);
    expect(calls.some(args => args[0] === "stop" && args.includes(ID(2)))).toBe(false);
    expect(container(2)?.running).toBe(true);
    expect(record().pendingCutover).toBeDefined();
  }, 20_000);

  it("a restarted candidate that stays prepared is neither taken as the authority nor stopped", async () => {
    await firstFrontKept();
    const candidate = control.boots.get(ID(2))!;
    candidate.runtime = { ...candidate.runtime, runtimeId: `${candidate.runtime.runtimeId}-again`, incarnation: "boot-again" };
    candidate.reply = { phase: "prepared", protocol: 1, runtime: candidate.runtime };
    calls.length = 0;
    await expect(launch()).rejects.toThrow(/is not serving/);
    expect(calls.some(args => args[0] === "stop" && args.includes(ID(2)))).toBe(false);
    expect(record().pendingCutover).toBeDefined();
    expect(record().current).toBe(1);
  }, 20_000);

  it("a host reboot inside the hand-off window (candidate restarted, front restarted, old revision left stopped) is finished by the next deploy", async () => {
    await launch();
    hooks.seedRefused = true; // the front starts empty, so its first target is written after it starts
    hooks.setRefusals = 3;
    hooks.onFrontRun = () => { die(container(2)!); restartFront(); };
    await expect(launch()).rejects.toThrow(/is not serving/);
    delete hooks.onFrontRun;
    expect(container(1)?.running).toBe(false);
    await launch();
    expect(record().revisions.find(item => item.revision === 2)?.status).toBe("replaced");
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
    expect(record().managed?.receipt.committedAdmissionGeneration).toBe(4);
  }, 20_000);

  // As omega deploy rollback / scale call the deployer for a deployment behind a front (the CLI's frontManagedRevision).
  const frontManaged = () => ({ expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true });

  it("a rollback behind a front moves the front to the earlier revision only after it is active, one generation up", async () => {
    await twoRevisions(); // r1, r2 (live, generation 1), the front; the rollback's candidate is ID(4)
    calls.length = 0; setInputs = [];
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: frontManaged() });
    // The rollback is a new revision (3) serving revision 1's image: the front moves to it.
    expect(setInputs).toEqual([{ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT }]);
    expect(target).toEqual({ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT });
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 2, targetRevision: 3 } });
    const activated = at(args => controlVerb(args) === "activate");
    expect(activated).toBeGreaterThanOrEqual(0);
    expect(at(args => args[0] === "stop" && args.includes(ID(2)))).toBeGreaterThan(activated);
    expect(at(isSet)).toBeGreaterThan(activated);
    expect(container(2)).toBeUndefined();
  });

  it("a scale behind a front moves the front to the new revision only after it is active, one generation up", async () => {
    await twoRevisions();
    calls.length = 0; setInputs = [];
    await scaleLocalDocker({ projectPath: root, name: NAME, memory: "512m", docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: frontManaged() });
    expect(setInputs).toEqual([{ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT }]);
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 2, targetRevision: 3 } });
    expect(record().revisions.find(item => item.revision === 3)).toMatchObject({ resources: { memory: "512m" } });
    const activated = at(args => controlVerb(args) === "activate");
    expect(activated).toBeGreaterThanOrEqual(0);
    expect(at(args => args[0] === "stop" && args.includes(ID(2)))).toBeGreaterThan(activated);
    expect(container(2)).toBeUndefined();
  });

  // `omega deploy env set|unset --local-docker` as the CLI calls the deployer: no managed options of its own.
  const changeEnv = (change: { set?: Record<string, string>; unset?: string[]; secrets?: Record<string, string> }) =>
    changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, ...change });
  const liveEnvironment = () => record().revisions.find(item => item.revision === record().current)?.environment;
  const envOf = (args: readonly string[]) => args.flatMap((arg, i) => arg === "--env" ? [args[i + 1]!] : []);

  it("env set behind a front cuts over on the same port: the front moves after activation and the old revision stops after", async () => {
    await launch({ env: { GREETING: "hello" } });
    await launch({ env: { GREETING: "hello" } }); // r2 behind the first front, recording GREETING=hello
    calls.length = 0; setInputs = [];
    const done = await changeEnv({ set: { GREETING: "hi", MODE: "fast" } });
    expect(done).toMatchObject({ revision: 3, port: USER_PORT, url: `http://127.0.0.1:${USER_PORT}` });
    expect(setInputs).toEqual([{ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT }]);
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 2, targetRevision: 3 } });
    expect(liveEnvironment()).toEqual({ env: { GREETING: "hi", MODE: "fast" }, secrets: [] });
    expect(envOf(revisionRuns()[0]!)).toEqual(expect.arrayContaining(["GREETING=hi", "MODE=fast"]));
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--network", NAMES.network, "--revision-mode", "candidate"]));
    const activated = at(args => controlVerb(args) === "activate");
    expect(activated).toBeGreaterThanOrEqual(0);
    expect(at(isSet)).toBeGreaterThan(activated);
    expect(at(args => args[0] === "stop" && args.includes(ID(2)))).toBeGreaterThan(at(isSet));
    expect(container(2)).toBeUndefined();
  });

  it("env unset behind a front keeps the remaining secrets by name only and cuts over the same way", async () => {
    await launch({ env: { GREETING: "hello", MODE: "fast" }, secrets: { API_KEY: "secret-value-one" } });
    await launch({ env: { GREETING: "hello", MODE: "fast" }, secrets: { API_KEY: "secret-value-one" } });
    calls.length = 0; setInputs = [];
    await changeEnv({ unset: ["MODE"], secrets: { API_KEY: "secret-value-two" } });
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
    expect(liveEnvironment()).toEqual({ env: { GREETING: "hello" }, secrets: ["API_KEY"] });
    const run = revisionRuns()[0]!;
    // The secret travels by name in argv and by value only in docker's own environment; the record never holds its value.
    expect(envOf(run)).toContain("API_KEY");
    expect(run.join(" ")).not.toContain("secret-value-two");
    expect(boxes.get(NAMES.container(3))!.options.env).toMatchObject({ API_KEY: "secret-value-two" });
    expect(JSON.stringify(record())).not.toContain("secret-value");
    expect(envOf(run)).not.toContain("MODE=fast");
    expect(setInputs).toEqual([{ generation: 2, host: NAMES.container(3), port: SERVE_CONTAINER_PORT }]);
  });

  it("an env change behind a front whose candidate fails health leaves the previous revision serving, and the error names it", async () => {
    await launch({ env: { GREETING: "hello" } });
    await launch({ env: { GREETING: "hello" } });
    const before = { ...record().front! };
    setInputs = [];
    unhealthy.add(3);
    await expect(changeEnv({ set: { GREETING: "hi" } })).rejects.toThrow(/Revision 2 still serves/);
    expect(setInputs).toEqual([]);
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
    expect(container(2)?.running).toBe(true);
    expect(record()).toMatchObject({ current: 2, front: before });
    expect(liveEnvironment()).toEqual({ env: { GREETING: "hello" }, secrets: [] });
    expect(record().pendingCutover).toBeUndefined();
  });

  it("an env change without a front is unchanged: an unmanaged stop-then-start on the same port, no front, no network", async () => {
    await deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, env: { GREETING: "hello" } });
    calls.length = 0;
    await changeEnv({ set: { GREETING: "hi" } });
    expect(record()).toMatchObject({ current: 2, port: USER_PORT });
    expect(record().front).toBeUndefined();
    expect(record().managed).toBeUndefined();
    expect(liveEnvironment()).toEqual({ env: { GREETING: "hi" }, secrets: [] });
    expect(frontRuns()).toEqual([]);
    expect(calls.some(args => args[0] === "network")).toBe(false);
    expect(revisionRuns()[0]).not.toContain("--revision-mode");
    expect(at(args => args[0] === "stop" && args.at(-1) === NAMES.container(1))).toBeLessThan(at(args => args[0] === "run" && args.includes("--detach")));
  });

  it("status shows the user's port and reads health from the live revision's own port", async () => {
    await twoRevisions();
    fetched = [];
    const status = await localDockerStatus({ projectRoot: root, name: NAME, docker });
    expect(status).toMatchObject({ url: `http://127.0.0.1:${USER_PORT}`, front: { generation: 1, targetRevision: 2 } });
    expect(fetched).toContain(`http://127.0.0.1:${container(2)!.port}/health`);
  });
});

describe("a managed deployment before its first front: env set, env unset, scale and rollback", () => {
  // `omega deploy env set|unset --local-docker` as the CLI calls the deployer: no managed options of its own.
  const changeEnv = (change: { set?: Record<string, string>; unset?: string[] }) =>
    changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, ...change });
  // As omega deploy rollback / scale call the deployer (the CLI's frontManagedRevision).
  const managedOptions = () => ({ expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true });
  const liveEnvironment = () => record().revisions.find(item => item.revision === record().current)?.environment;

  it("env set on a managed deployment with no front starts a managed candidate and adds the first front", async () => {
    await launch({ env: { WALK_COLOR: "blue" } });
    expect(record().front).toBeUndefined();
    expect(record().managed).toBeDefined();
    calls.length = 0; setInputs = [];
    const done = await changeEnv({ set: { WALK_COLOR: "green" } });
    expect(done).toMatchObject({ revision: 2, port: USER_PORT, url: `http://127.0.0.1:${USER_PORT}` });
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--revision-mode", "candidate", "--network", NAMES.network]));
    expect(frontRuns()).toHaveLength(1);
    expect(record()).toMatchObject({ current: 2, port: USER_PORT, front: { generation: 1, targetRevision: 2 } });
    expect(record().pendingCutover).toBeUndefined();
    expect(liveEnvironment()).toEqual({ env: { WALK_COLOR: "green" }, secrets: [] });
    expect(target).toEqual({ generation: 1, host: NAMES.container(2), port: SERVE_CONTAINER_PORT });
  });

  it("env unset after it cuts over behind the front the first change added", async () => {
    await launch({ env: { WALK_COLOR: "blue", MODE: "fast" } });
    await changeEnv({ set: { WALK_COLOR: "green" } });
    calls.length = 0; setInputs = [];
    await changeEnv({ unset: ["MODE"] });
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--revision-mode", "candidate"]));
    expect(frontRuns()).toHaveLength(0);
    expect(record()).toMatchObject({ current: 3, front: { generation: 2, targetRevision: 3 } });
    expect(liveEnvironment()).toEqual({ env: { WALK_COLOR: "green" }, secrets: [] });
  });

  it("scale of a managed deployment with no front, given the managed options, adds the first front", async () => {
    await launch();
    calls.length = 0; setInputs = [];
    await scaleLocalDocker({ projectPath: root, name: NAME, memory: "768m", docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: managedOptions() });
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--revision-mode", "candidate"]));
    expect(record()).toMatchObject({ current: 2, port: USER_PORT, front: { generation: 1, targetRevision: 2 } });
    expect(record().revisions.find(item => item.revision === 2)).toMatchObject({ resources: { memory: "768m" } });
  });

  it("rollback of a managed deployment with no front, given the managed options, adds the first front", async () => {
    await launch();
    await launch({}, false); // r2 managed, still front-less
    expect(record()).toMatchObject({ current: 2 });
    expect(record().front).toBeUndefined();
    calls.length = 0; setInputs = [];
    await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 1, docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: managedOptions() });
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--revision-mode", "candidate"]));
    // The rollback is a new revision (3) serving revision 1's image.
    expect(record()).toMatchObject({ current: 3, port: USER_PORT, front: { generation: 1, targetRevision: 3 } });
  });

  it("an env change says it is changing settings, and a scale keeps its limits line", async () => {
    await launch({ env: { WALK_COLOR: "blue" } });
    const lines: string[] = [];
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, set: { WALK_COLOR: "green" }, log: (line) => lines.push(line) });
    expect(lines).toContain(`Changing settings: revision 2 serves the image built by r1 (tagged ${NAMES.image(2)}) with the new environment`);
    expect(lines.some(line => line.startsWith("Scaling"))).toBe(false);
    lines.length = 0;
    await scaleLocalDocker({ projectPath: root, name: NAME, memory: "768m", docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: managedOptions(), log: (line) => lines.push(line) });
    expect(lines.filter(line => /^Scaling: revision 3 serves the image built by r1 \(tagged \S+\) with new limits$/.test(line))).toHaveLength(1);
    expect(lines.some(line => line.startsWith("Changing settings"))).toBe(false);
  });

  const readLogs = async (revision: number) => {
    const lines: string[] = [];
    for await (const event of localDockerLogs({ projectRoot: root, name: NAME, revision, docker })) {
      if (event.kind === "line") lines.push(event.line);
      else if (event.kind === "end") lines.push(`end: ${event.reason}`);
    }
    return lines;
  };

  it("a managed env change whose revision fails health names the cause from its last log line and where to read its log, which stays readable", async () => {
    await launch({ env: { WALK_COLOR: "blue" } });
    await changeEnv({ set: { WALK_COLOR: "green" } }); // r2 behind the first front
    unhealthy.add(3);
    hooks.logs = "Listening on 0.0.0.0:8787\nRevision ownership lost\n";
    const failure = await changeEnv({ set: { WALK_COLOR: "red" } }).then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/Revision 2 still serves/);
    expect(message).toContain('Its last log line: "Revision ownership lost".');
    expect(message).toContain(`See omega deploy logs --local-docker --name ${NAME} --revision 3.`);
    expect(container(3)).toBeUndefined();
    const lines = await readLogs(3);
    expect(lines).toEqual(expect.arrayContaining(["Listening on 0.0.0.0:8787", "Revision ownership lost"]));
    expect(lines.at(-1)).toBe("end: complete");
  });

  it("an unmanaged env change whose revision fails health names the cause and where to read its log, which stays readable", async () => {
    await deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, env: { GREETING: "hello" } });
    unhealthy.add(2);
    hooks.logs = "Error: Cannot find module './graph.js'\n";
    const failure = await changeEnv({ set: { GREETING: "hi" } }).then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/Revision 2 of fixture did not become healthy: .*Revision 1 is serving again\./);
    expect(message).toContain(`Its last log line: "Error: Cannot find module './graph.js'".`);
    expect(message).toContain(`See omega deploy logs --local-docker --name ${NAME} --revision 2.`);
    expect(container(2)).toBeUndefined();
    expect(await readLogs(2)).toEqual(expect.arrayContaining(["Error: Cannot find module './graph.js'", "end: complete"]));
  });

  it("logs reads a revision when the built-in prototypes are frozen, as the omega CLI freezes them", async () => {
    await launch();
    // %AsyncGeneratorPrototype%'s return and throw read-only, as after the CLI's intrinsic freeze; restored after.
    const prototype = Object.getPrototypeOf(Object.getPrototypeOf((async function* () { /* none */ })())) as object;
    const saved = (["return", "throw"] as const).map((key) => [key, Object.getOwnPropertyDescriptor(prototype, key)!] as const);
    for (const [key, descriptor] of saved) Object.defineProperty(prototype, key, { ...descriptor, writable: false });
    try {
      hooks.logs = "omega serve: revision active; admission generation 1\n";
      // (The simulated inspect gives no ownership evidence, so the read ends with "no container"; what matters is that it ends.)
      expect((await readLogs(1)).at(-1)).toMatch(/^end: /);
    } finally { for (const [key, descriptor] of saved) Object.defineProperty(prototype, key, descriptor); }
  });

  it("the env change options: a committed managed receipt with or without a front; none for an unmanaged, inherited or getter field", () => {
    const receipt = { committedAdmissionGeneration: 4 };
    const base = { schema: "omega-local-deployment/1", name: NAME, current: 1, revisions: [] };
    const of = (value: object) => frontEnvRevision(value as unknown as LocalDeploymentRecord);
    expect(of({ ...base, managed: { receipt } })).toEqual({ expectedAdmissionGeneration: 4, frontCutover: true });
    expect(of({ ...base, managed: { receipt }, front: { generation: 1 } })).toEqual({ expectedAdmissionGeneration: 4, frontCutover: true });
    expect(of(base)).toBeUndefined();
    expect(of({ ...base, managed: { receipt: { committedAdmissionGeneration: -1 } } })).toBeUndefined();
    expect(of({ ...base, managed: { receipt: { committedAdmissionGeneration: 1.5 } } })).toBeUndefined();
    expect(of(Object.assign(Object.create({ managed: { receipt } }), base))).toBeUndefined();
    let read = false;
    const getter = Object.defineProperty({ ...base, front: { generation: 1 } }, "managed", { enumerable: true, get: () => { read = true; return { receipt }; } });
    expect(of(getter)).toBeUndefined();
    expect(read).toBe(false);
    const nested = { ...base, managed: Object.defineProperty({}, "receipt", { enumerable: true, get: () => receipt }) };
    expect(of(nested)).toBeUndefined();
  });
});

describe("a failed revision's kept log when its revision number is used again", () => {
  const plain = () => deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0 });
  const rollback = (revision: number) => rollbackLocalDocker({ projectPath: root, name: NAME, revision, docker, healthTimeoutMs: 0 });
  const readLogs = async (revision: number, tail?: number) => {
    const lines: string[] = [];
    for await (const event of localDockerLogs({ projectRoot: root, name: NAME, revision, docker, ...(tail === undefined ? {} : { tail }) })) {
      if (event.kind === "line") lines.push(event.line);
      else if (event.kind === "end") lines.push(`end: ${event.reason}`);
    }
    return lines;
  };
  const BANNER = "[omega: revision 1 failed and its container was removed; its last output follows]";

  it("LOGS-LOCAL-REVISION-REUSED a rollback that fails keeps r1's log; after r1 succeeds and is replaced, logs --revision 1 shows no failure", async () => {
    // Round 11: a rollback records a new revision, so the failed rollback is r3 (its log kept under r3) and r1's number is not used again.
    await plain(); await plain();
    unhealthy.add(3); hooks.logs = "Error: boom\n";
    const failure = await rollback(1).then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toContain('Its last log line: "Error: boom".');
    expect(message).toContain(`See omega deploy logs --local-docker --name ${NAME} --revision 3.`);
    hooks.logs = "omega serve: listening\n";
    await rollback(1);
    expect(record().current).toBe(4);
    await plain();
    expect(record().current).toBe(5);
    expect(container(1)).toBeUndefined();
    const lines = await readLogs(1);
    expect(lines).not.toContain(BANNER);
    expect(lines).not.toContain("Error: boom");
  });

  it("LOGS-LOCAL-REVISION-LIVE a kept log is not printed for a revision the record says is live", async () => {
    await plain();
    await writeFile(path.join(recordDirectory(root, NAME), "revision-r1.log"), "Error: an older failure\n", { mode: 0o600 });
    boxes.delete(NAMES.container(1));
    const lines = await readLogs(1);
    expect(lines).not.toContain(BANNER);
    expect(lines).toEqual(["end: no container"]);
  });

  it("DEPLOY-LOCAL-REVISION-STAMP every revision's container is started with its own revision stamp, a rollback's too", async () => {
    await plain(); await plain();
    calls.length = 0;
    await rollback(1);
    const args = revisionRuns().at(-1)!;
    // The rollback's new revision (3) carries its own stamp.
    expect(args.filter((arg, index) => arg === "--env" && args[index + 1] === "OMEGA_DEPLOY_REVISION=3")).toHaveLength(1);
    const plan = { container: "c", image: "i", port: 1, volume: "v", prefix: PREFIX, name: NAME, revision: 4, env: {}, secrets: [] };
    expect(runArgs(plan).join(" ")).toContain("--env OMEGA_DEPLOY_REVISION=4");
    const stamped = runArgs({ ...plan, env: { OMEGA_DEPLOY_REVISION: "4" } });
    expect(stamped.filter((arg) => arg.startsWith("OMEGA_DEPLOY_REVISION"))).toEqual(["OMEGA_DEPLOY_REVISION=4"]);
  });
  it("LOGS-LOCAL-REVISION-TAIL --tail reads the end of a kept log", async () => {
    await plain(); await plain();
    // The failed rollback is revision 3: its kept log is read under r3.
    unhealthy.add(3); hooks.logs = "one\ntwo\nthree\n";
    await expect(rollback(1)).rejects.toThrow(/did not become healthy/);
    const banner = BANNER.replace("revision 1 failed", "revision 3 failed");
    expect(await readLogs(3, 1)).toEqual([banner, "three", "end: complete"]);
    expect(await readLogs(3)).toEqual([banner, "one", "two", "three", "end: complete"]);
  });

  it("LOGS-LOCAL-REVISION-NOT-KEPT names no logs command when the log could not be kept", async () => {
    await plain();
    // revision-r2.log is a directory with a file in it: neither removed before r2 starts nor replaced by the kept log.
    await mkdir(path.join(recordDirectory(root, NAME), "revision-r2.log", "x"), { recursive: true });
    unhealthy.add(2); hooks.logs = "Error: boom\n";
    const failure = await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, set: { GREETING: "hi" } })
      .then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toContain('Its last log line: "Error: boom".');
    expect(message).not.toContain("omega deploy logs");
  });

  it("LOGS-LOCAL-REVISION-ROLLBACK-ENTRIES a rollback whose entries do not load names the last log line and the kept log", async () => {
    await plain(); await plain();
    hooks.logs = "Error: Cannot find module './graph.js'\n";
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => String(input).endsWith("/health") ? Response.json({ status: "ok", worker: "ready" })
      : Response.json({ entries: [{ id: "greet", status: "failed", loadError: { code: "load_failed", message: "Cannot find module './graph.js'" } }] }));
    const failure = await rollback(1).then(() => undefined, (error: unknown) => error);
    const message = failure instanceof Error ? failure.message : String(failure);
    // The rollback's new revision (3) is the one that did not start.
    expect(message).toMatch(/Revision 3 of fixture did not start: /);
    expect(message).toContain(`Its last log line: "Error: Cannot find module './graph.js'".`);
    expect(message).toContain(`See omega deploy logs --local-docker --name ${NAME} --revision 3.`);
  });
});

describe("a failed revision's kept log holds no secret value", () => {
  // Synthetic values only: a planted --secret value and two shapes the container prints on its own.
  const PLANTED = "planted-secret-0123456789abcdefg";
  const SHAPED_OPENAI = `sk-${"fake".repeat(6)}`, SHAPED_AWS = `AKIA${"FAKE".repeat(4)}`;
  const keptFile = (revision: number) => path.join(recordDirectory(root, NAME), `revision-r${revision}.log`);
  const failChangeError = async (logs: string, secrets: Record<string, string> = { API_KEY: PLANTED }) => {
    await deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, env: { GREETING: "hello" } });
    unhealthy.add(2); hooks.logs = logs;
    return await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, set: { GREETING: "hi" }, secrets })
      .then(() => undefined, (error: unknown) => error);
  };
  const failChange = async (logs: string) => {
    const failure = await failChangeError(logs);
    return failure instanceof Error ? failure.message : String(failure);
  };
  const readLogs = async (revision: number) => {
    const lines: string[] = [];
    for await (const event of localDockerLogs({ projectRoot: root, name: NAME, revision, docker })) if (event.kind === "line") lines.push(event.line);
    return lines;
  };

  it("LOGS-LOCAL-REVISION-MASK-VALUE a --secret value the container printed is not in the kept file, and logs shows it masked", async () => {
    expect(PLANTED).toHaveLength(32);
    // Printed bare, with no name beside it, so only the value itself can be masked.
    await failChange(`booting with ${PLANTED} set\nError: boom\n`);
    const bytes = await readFile(keptFile(2));
    expect(bytes.includes(Buffer.from(PLANTED))).toBe(false);
    const lines = await readLogs(2);
    expect(lines).toContain("booting with [redacted] set");
    expect(lines.join("\n")).not.toContain(PLANTED);
  });

  it("LOGS-LOCAL-REVISION-MASK-SHAPE secret shapes the container printed on its own are not in the kept file", async () => {
    await failChange(`openai ${SHAPED_OPENAI}\naws ${SHAPED_AWS}\nError: boom\n`);
    const bytes = await readFile(keptFile(2));
    expect(bytes.includes(Buffer.from(SHAPED_OPENAI))).toBe(false);
    expect(bytes.includes(Buffer.from(SHAPED_AWS))).toBe(false);
    expect(bytes.toString("utf8")).toContain("Error: boom");
  });

  it("LOGS-LOCAL-REVISION-MASK-LAST-LINE the error's quoted last log line is masked too", async () => {
    const message = await failChange(`Error: key ${PLANTED} refused\n`);
    expect(message).toContain('Its last log line: "Error: key [redacted] refused".');
    expect(message).not.toContain(PLANTED);
  });

  it("LOGS-LOCAL-REVISION-MASK-LAST-LINE-SHAPE a secret shape in the quoted last log line is masked", async () => {
    const message = await failChange(`Error: ${SHAPED_OPENAI} rejected\n`);
    expect(message).toContain('Its last log line: "Error: [redacted] rejected".');
    expect(message).not.toContain(SHAPED_OPENAI);
  });

  it("LOGS-LOCAL-REVISION-MASK-SHORT-SECRET a 6-character --secret value the container printed is in neither the kept file, the error nor its output", async () => {
    const SHORT = "s3cr6t";
    const failure = await failChangeError(`booting with ${SHORT} set\nError: key ${SHORT} refused\n`, { API_KEY: SHORT });
    expect(failure).toBeInstanceOf(LocalDeployError);
    const { message, logs } = failure as LocalDeployError;
    expect(message).toContain('Its last log line: "Error: key [redacted] refused".');
    const bytes = await readFile(keptFile(2));
    for (const text of [message, logs!, bytes.toString("utf8"), (await readLogs(2)).join("\n")]) expect(text).not.toContain(SHORT);
  });

  it("LOGS-LOCAL-REVISION-MASK-ERROR-LOGS a failed start's error carries only the masked output, which the CLI prints as its container output", async () => {
    const failure = await failChangeError(`booting with ${PLANTED} set\nopenai ${SHAPED_OPENAI}\nError: boom\n`);
    expect(failure).toBeInstanceOf(LocalDeployError);
    const { message, logs } = failure as LocalDeployError;
    expect(logs).toBeDefined();
    expect(logs).toContain("booting with [redacted] set");
    expect(logs).toContain("Error: boom");
    for (const text of [message, logs!]) {
      expect(text).not.toContain(PLANTED);
      expect(text).not.toContain(SHAPED_OPENAI);
    }
  });
});

// Round 11, group E (RED first): the progress lines of env set and scale name the revision that built the image and the tag served
// (as `omega deploy revisions` does: `omega-deploy-ux:r4 (image from r1)`); the first front's Stopping line says what the front is; a
// local scale can clear a limit (`--memory none`, `--cpus none`).
describe("round 11 group E: progress lines name the image's building revision and the front; a scale clears a limit", () => {
  const managedOptions = () => ({ expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true });

  it("R11-E-S4: env set and scale say the image built by r1 and the tag served, through a re-tag chain", async () => {
    await launch({ env: { WALK_COLOR: "blue" } });
    const lines: string[] = [];
    await changeLocalDockerEnv({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, set: { WALK_COLOR: "green" }, log: (line) => lines.push(line) });
    expect(lines).toContain(`Changing settings: revision 2 serves the image built by r1 (tagged ${NAMES.image(2)}) with the new environment`);
    lines.length = 0;
    await scaleLocalDocker({ projectPath: root, name: NAME, memory: "768m", docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: managedOptions(), log: (line) => lines.push(line) });
    expect(lines).toContain(`Scaling: revision 3 serves the image built by r1 (tagged ${NAMES.image(3)}) with new limits`);
    expect(lines.join("\n")).not.toContain("revision 2's image");
  });

  it("R11-E-S3: the first front's Stopping line names the front container and says what it does", async () => {
    await launch();
    const lines: string[] = [];
    await launch({ log: (line) => lines.push(line) });
    expect(lines.filter((line) => line.startsWith("Stopping"))).toEqual([
      `Stopping revision 1 (it drains: in-flight runs get ${CONTAINER_STOP_TIMEOUT_S} s); its port ${USER_PORT} moves to ${NAMES.front}, a small proxy that keeps the URL while revisions change`]);
    expect(lines.join("\n")).not.toContain("deployment's front");
  });

  it("R11-E-SCALE-NONE: a scale with clearLimits serves no memory limit and reports the change from the old one", async () => {
    await launch({ memory: "768m", cpus: 2 });
    calls.length = 0;
    const done = await scaleLocalDocker({ projectPath: root, name: NAME, clearLimits: ["memory"], docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision: managedOptions() } as Parameters<typeof scaleLocalDocker>[0]);
    expect(revisionRuns()[0]).not.toContain("--memory");
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--cpus", "2"]));
    expect(record().revisions.find(item => item.revision === 2)!.resources).toEqual({ cpus: 2 });
    expect(done).toMatchObject({ limits: { memory: null, cpus: 2 }, limitChanges: [{ limit: "memory", serves: null, was: "768m", wasRevision: 1 }] });
  });

  it("R11-E-SCALE-NONE-REFUSED: a scale that both sets and clears one limit is refused before Docker runs", async () => {
    await launch({ memory: "768m" });
    calls.length = 0;
    await expect(scaleLocalDocker({ projectPath: root, name: NAME, memory: "1g", clearLimits: ["memory"], docker, healthTimeoutMs: 0 } as Parameters<typeof scaleLocalDocker>[0]))
      .rejects.toThrow(/--memory/);
    expect(calls).toEqual([]);
  });
});

describe("a redeploy whose live managed container was removed by hand (docker rm)", () => {
  // The recorded boot is gone, so it holds no authority and cannot compensate a cutover: the redeploy boots the new revision in its place.
  async function liveRemoved(stopped: boolean) {
    await launch();
    if (stopped) {
      const held = record();
      writeLocalRecord(root, { ...held, stopped: { at: "2026-11-28T15:31:01.486Z", by: "omega deploy", cancelInFlight: false } }, localRecordGeneration(held));
    }
    boxes.delete(NAMES.container(1));
    calls.length = 0;
  }

  it("LIVE-GONE-REDEPLOY a stopped deployment comes back stopped on a new revision with its own container, and settles", async () => {
    await liveRemoved(true);
    const deployed = await launch();
    expect(deployed).toMatchObject({ revision: 2, port: USER_PORT });
    const kept = record();
    expect(kept.pendingCutover).toBeUndefined();
    expect(kept.pendingBootstrap).toBeUndefined();
    expect(kept).toMatchObject({ current: 2, stopped: { at: "2026-11-28T15:31:01.486Z", by: "omega deploy" } });
    expect(kept.managed?.containerId).toBe(container(2)!.id);
    expect(kept.managed?.receipt.runtime.revision).toBe(2);
    expect(kept.revisions.find(item => item.revision === 2)?.status).toBe("live");
    // The new revision serves the user's port itself, starts stopped, and boots as the deployment's first managed boot again.
    expect(revisionRuns()).toHaveLength(1);
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--publish", `127.0.0.1:${USER_PORT}:${SERVE_CONTAINER_PORT}`, "--revision-mode", "bootstrap"]));
    expect(revisionRuns()[0]!.some(arg => arg === "OMEGA_DEPLOYMENT_STOPPED=1")).toBe(true);
    expect(frontRuns()).toEqual([]);
    expect(calls.filter(args => controlVerb(args) === "compensate")).toEqual([]);
  });

  it("LIVE-GONE-REDEPLOY-SERVING a deployment that was serving comes back serving on a new revision, with no cutover left to reconcile", async () => {
    await liveRemoved(false);
    const deployed = await launch();
    expect(deployed).toMatchObject({ revision: 2, port: USER_PORT });
    expect(record()).toMatchObject({ current: 2 });
    expect(record().pendingCutover).toBeUndefined();
    expect(record().managed?.containerId).toBe(container(2)!.id);
    expect(revisionRuns()[0]).toEqual(expect.arrayContaining(["--revision-mode", "bootstrap"]));
  });
});

describe("a bridge project behind a front", () => {
  const makeBridgeProject = async () => {
    const file = path.join(root, "omega.studio.json");
    const config = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...config, entries: [], bridge: {
      image: `registry.example.invalid/team/agent@sha256:${"0".repeat(64)}`, command: ["/opt/container-go/bridge"] } }));
  };

  it("BRIDGE-BEHIND-FRONT redeploys a bridge project served behind a front via sequential handover and front retarget", async () => {
    await twoRevisions();
    expect(record().front).toBeDefined();
    const beforeFront = record().front!;
    await makeBridgeProject();
    calls.length = 0;

    const deployed = await launch();
    expect(deployed).toMatchObject({ revision: 3, previousRevision: 2, port: USER_PORT });
    // Old bridge container is drained and stopped BEFORE the new candidate starts (exclusive /data handover).
    const stopOld = calls.findIndex((args) => args[0] === "stop" && args.at(-1) === `${PREFIX}-${NAME}-r2`);
    const runNew = calls.findIndex((args) => args[0] === "run" && args.includes("--detach") && args[args.indexOf("--name") + 1] === `${PREFIX}-${NAME}-r3`);
    expect(stopOld).toBeGreaterThanOrEqual(0);
    expect(runNew).toBeGreaterThan(stopOld);
    // Candidate runs on an ephemeral loopback port on the deployment network (never colliding with the front on USER_PORT).
    const runArgsNew = calls[runNew]!;
    expect(runArgsNew).toEqual(expect.arrayContaining(["--network", NAMES.network, "--revision-mode", "bootstrap"]));
    const published = runArgsNew[runArgsNew.indexOf("--publish") + 1]!;
    expect(published).not.toContain(`:${USER_PORT}:`);
    // Existing front stays running and is retargeted to revision 3 at generation + 1.
    expect(front()?.running).toBe(true);
    expect(record().current).toBe(3);
    expect(record().front).toMatchObject({ containerId: beforeFront.containerId, generation: beforeFront.generation + 1, targetRevision: 3 });
    expect(record().revisions.find((item) => item.revision === 3)?.port).toBeGreaterThan(0);
    expect(record().revisions.find((item) => item.revision === 3)?.port).not.toBe(USER_PORT);
  });

  it("BRIDGE-BEHIND-FRONT restores the previous revision behind the front if the new bridge candidate fails health", async () => {
    await twoRevisions();
    const beforeFront = record().front!;
    await makeBridgeProject();
    unhealthy.add(3);
    calls.length = 0;

    await expect(launch({ healthTimeoutMs: 2_000 })).rejects.toThrow("Revision 2 is serving again");
    expect(container(2)?.running).toBe(true);
    expect(front()?.running).toBe(true);
    expect(record().current).toBe(2);
    expect(record().front).toMatchObject({ containerId: beforeFront.containerId, targetRevision: 2 });
  });

  it("BRIDGE-BEHIND-FRONT refuses before stopping when refuseInPlaceReplace is explicitly requested", async () => {
    await twoRevisions();
    await makeBridgeProject();
    const before = record();
    calls.length = 0;
    const refused = launch({ managedRevision: { expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, refuseInPlaceReplace: true } });
    await expect(refused).rejects.toThrow(LocalDeployError);
    await expect(refused).rejects.toThrow("refuses to stop a live revision in place");
    expect(calls.filter((args) => args[0] === "stop" || args[0] === "rm" || args[0] === "create" || (args[0] === "run" && args.includes("--detach")))).toEqual([]);
    expect(container(2)?.running).toBe(true);
    expect(front()?.running).toBe(true);
    expect(record()).toEqual(before);
  });

  it("BRIDGE-BEHIND-FRONT scale and rollback on a bridge project behind a front hand over sequentially and retarget the front", async () => {
    await twoRevisions();
    await makeBridgeProject();
    const beforeScaleFront = record().front!;
    calls.length = 0;

    const scaled = await scaleLocalDocker({ projectPath: root, name: NAME, docker, healthTimeoutMs: 0, memory: "512m",
      managedRevision: { expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true } });
    expect(scaled).toMatchObject({ revision: 3, previousRevision: 2, port: USER_PORT });
    const stopBeforeScale = calls.findIndex((args) => args[0] === "stop" && args.at(-1) === `${PREFIX}-${NAME}-r2`);
    const runScale = calls.findIndex((args) => args[0] === "run" && args.includes("--detach") && args[args.indexOf("--name") + 1] === `${PREFIX}-${NAME}-r3`);
    expect(stopBeforeScale).toBeGreaterThanOrEqual(0);
    expect(runScale).toBeGreaterThan(stopBeforeScale);
    expect(record().front).toMatchObject({ containerId: beforeScaleFront.containerId, generation: beforeScaleFront.generation + 1, targetRevision: 3 });

    const beforeRollbackFront = record().front!;
    calls.length = 0;
    const rolled = await rollbackLocalDocker({ projectPath: root, name: NAME, revision: 2, docker, healthTimeoutMs: 0,
      managedRevision: { expectedAdmissionGeneration: record().managed!.receipt.committedAdmissionGeneration, frontCutover: true } });
    expect(rolled).toMatchObject({ revision: 4, previousRevision: 3, port: USER_PORT });
    const stopBeforeRollback = calls.findIndex((args) => args[0] === "stop" && args.at(-1) === `${PREFIX}-${NAME}-r3`);
    const runRollback = calls.findIndex((args) => args[0] === "run" && args.includes("--detach") && args[args.indexOf("--name") + 1] === `${PREFIX}-${NAME}-r4`);
    expect(stopBeforeRollback).toBeGreaterThanOrEqual(0);
    expect(runRollback).toBeGreaterThan(stopBeforeRollback);
    expect(record().front).toMatchObject({ containerId: beforeRollbackFront.containerId, generation: beforeRollbackFront.generation + 1, targetRevision: 4 });
  });
});
