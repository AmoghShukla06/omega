// F5: "Revision <n> of <name> did not take over (<why>)..." drops one trailing period from why so
// an error message ending in a period reads "(cause)." or "(cause);" instead of ".)." or ".);".
// Deterministic Docker, control and front simulation (copied minimally from local-docker-front-cutover.test.ts);
// no daemon, no live traffic.
import { createHash as ownerHash } from "node:crypto";
import { realpathSync as ownerRealpath } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { changeLocalDockerEnv, deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { LABELS, localNames, readLocalRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";

const ownerOf = (project: string): string => ownerHash("sha256").update(ownerRealpath(project)).digest("hex");

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined),
  ensureDependencyImage: vi.fn(),
  projectBuildArgs: vi.fn(),
  relabelImage: vi.fn(async () => undefined),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => ownerOf(projectRoot)),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));

const NAME = "fixture", PREFIX = "omega-deploy", NAMES = localNames(PREFIX, NAME), USER_PORT = 18471;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const ID_FORMAT = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const IMAGE_IDENTITY = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
const CONTAINER_IDENTITY = '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';
const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "" });
type Box = {
  id: string; running: boolean; args: readonly string[]; options: DockerCallOptions;
  labels: Record<string, string>; port: number; front: boolean; state?: string; policy: string;
};
type Target = { generation: number; host: string; port: number };

let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let boxes: Map<string, Box>;
let networks: Set<string>;
let serial: number;
let target: Target | undefined;
let volumes: Map<string, Record<string, string>>;
let stateTargets: Map<string, Target>;
let healthError: Map<number, string>;
let hooks: { refuseStop?: boolean; failFrontStart?: string };

const ID = (n: number) => n.toString(16).padStart(64, "0");
const labelsOf = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => arg === "--label" ? [args[i + 1]!.split(/=(.*)/s).slice(0, 2)] : []));
const published = (args: readonly string[]) => Number(args[args.indexOf("--publish") + 1]!.split(":")[1]);
const byRef = (ref: string) => [...boxes].find(([name, box]) => name === ref || box.id === ref);
const imageIdOf = (ref: string) => [...ref].reduce((sum, ch) => (sum * 31 + ch.charCodeAt(0)) % 0xffffffff, 7).toString(16).padStart(8, "0").repeat(8);
const isSeed = (args: readonly string[]) => args[0] === "run" && args.includes("--rm") && args.at(-1) === "set";

function launch(extra: Partial<LocalDockerDeployOptions> = {}) {
  const generation = readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
  const managedRevision = { expectedAdmissionGeneration: generation, frontCutover: true } as NonNullable<LocalDockerDeployOptions["managedRevision"]>;
  return deployLocalDocker({ projectPath: root, name: NAME, port: USER_PORT, docker, healthTimeoutMs: 0, portReleaseMs: 300, managedRevision, ...extra });
}

async function twoRevisions() {
  await launch();
  await launch();
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64));
  vi.stubEnv("OMEGA_HOME", "");
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "takeover-wording-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake();
  boxes = new Map();
  networks = new Set();
  serial = 0;
  target = undefined;
  volumes = new Map();
  stateTargets = new Map();
  healthError = new Map();
  hooks = {};

  vi.mocked(waitForHealth).mockReset().mockImplementation(async (base, options = {}) => {
    const failure = options.revision === undefined ? undefined : healthError.get(options.revision);
    if (failure !== undefined) throw new Error(failure);
    const box = [...boxes.values()].find(item => item.running && !item.front && item.port === Number(new URL(base).port));
    if (box !== undefined && box.args.includes("--revision-mode") && !control.active(box.id)) {
      throw new Error("A prepared candidate does not serve before activation");
    }
    return { status: "ok" } as never;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    String(input).endsWith("/health") ? Response.json({ status: "ok", worker: "ready" })
      : Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));

  docker = async (args, options = {}) => {
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{json .Config.Labels}}")) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      return ok(JSON.stringify({
        [LABELS.bundle]: item?.bundleSha256, [LABELS.revision]: String(revision),
        [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root)
      }));
    }
    if (args[0] === "image" && args[1] === "inspect" && args.includes(IMAGE_IDENTITY)) {
      const revision = Number(args.at(-1)!.split(":r")[1]);
      const item = readLocalRecord(root, NAME)?.revisions.find(entry => entry.revision === revision);
      if (item === undefined) return { code: 1, stdout: "", stderr: `Error: No such image: ${args.at(-1)}` };
      return ok(JSON.stringify({
        id: `sha256:${imageIdOf(args.at(-1)!)}`,
        labels: {
          [LABELS.bundle]: item.bundleSha256, [LABELS.revision]: String(revision),
          [LABELS.name]: NAME, [LABELS.prefix]: PREFIX, [LABELS.owner]: ownerOf(root)
        }
      }));
    }
    if (args[0] === "image" && args[1] === "inspect" && args.includes("{{.Id}}")) {
      return ok(`sha256:${imageIdOf(args.at(-1)!)}`);
    }
    if (args[0] === "image" && args[1] === "inspect") {
      return ok(JSON.stringify([{ Id: "runtime", Config: {
        Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
      } }]));
    }
    if (args[0] === "image") return ok();
    if (args[0] === "volume" && args[1] === "ls") return ok();
    if (args[0] === "volume" && args[1] === "inspect") {
      const labels = volumes.get(args.at(-1)!);
      if (labels === undefined && args.at(-1) !== NAMES.volume) return { code: 1, stdout: "", stderr: `Error: No such volume: ${args.at(-1)}` };
      return ok(JSON.stringify({ createdAt: "volume-created", labels: labels ?? {} }));
    }
    if (args[0] === "volume" && args[1] === "create") {
      if (!volumes.has(args.at(-1)!)) volumes.set(args.at(-1)!, labelsOf(args));
      return ok(args.at(-1));
    }
    if (args[0] === "volume" && args[1] === "rm") {
      if ([...boxes.values()].some(box => box.state === args.at(-1))) {
        return { code: 1, stdout: "", stderr: `Error response from daemon: remove ${args.at(-1)}: volume is in use` };
      }
      volumes.delete(args.at(-1)!);
      stateTargets.delete(args.at(-1)!);
      return ok(args.at(-1));
    }
    if (args[0] === "volume") return ok(args.at(-1));
    if (args[0] === "network" && args[1] === "inspect") {
      return networks.has(args.at(-1)!) ? ok("e".repeat(64)) : { code: 1, stdout: "", stderr: `No such network: ${args.at(-1)}` };
    }
    if (args[0] === "network" && args[1] === "create") {
      networks.add(args.at(-1)!);
      return ok("e".repeat(64));
    }
    if (args[0] === "container" && args[1] === "ls") {
      return ok([...boxes].map(([name, box]) => `${box.id} ${name}`).join("\n"));
    }
    if (args[0] === "logs") {
      return byRef(args.at(-1)!) === undefined
        ? { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` }
        : { code: 0, stdout: "", stderr: "" };
    }
    if (isSeed(args)) {
      const state = args[args.indexOf("--volume") + 1]!.split(":")[0]!;
      const next = JSON.parse(String(options.input)) as Target;
      const held = stateTargets.get(state)?.generation ?? 0;
      if (next.generation > held) stateTargets.set(state, next);
      return ok(JSON.stringify({ ok: next.generation > held, generation: Math.max(next.generation, held) }));
    }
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
      const isFront = labels["org.omega.deploy.role"] === "front";
      if (isFront && hooks.failFrontStart !== undefined) return { code: 1, stdout: "", stderr: hooks.failFrontStart };
      if ([...boxes.values()].some(box => box.running && box.port === port)) {
        return { code: 125, stdout: "", stderr: `Bind for 127.0.0.1:${port} failed: port is already allocated` };
      }
      const id = ID(++serial);
      const state = isFront && args.includes("--volume") ? args[args.indexOf("--volume") + 1]!.split(":")[0]! : undefined;
      const policy = args.includes("--restart") ? args[args.indexOf("--restart") + 1]! : "no";
      boxes.set(name, { id, running: true, args, options: { ...options }, labels, port, front: isFront, policy, ...(state === undefined ? {} : { state }) });
      if (isFront) target = state === undefined ? undefined : stateTargets.get(state);
      else control.started(args, id, { ...options });
      return ok(id);
    }
    const found = byRef(args.at(-1)!) ?? (args[0] === "exec" ? byRef(args[args[1] === "-i" ? 4 : 1]!) : undefined);
    if (args[0] === "exec") {
      if (!found || !found[1].running) return { code: 1, stdout: "", stderr: "container is not running" };
      if (!found[1].front) return control.exec(args, options);
      if (args.at(-1) === "set") {
        const next = JSON.parse(String(options.input)) as Target;
        const accepted = next.generation > (target?.generation ?? 0);
        if (accepted) {
          target = next;
          if (found[1].state !== undefined) stateTargets.set(found[1].state, next);
        }
        return ok(JSON.stringify({ ok: accepted, generation: accepted ? next.generation : target?.generation ?? 0 }));
      }
      return ok(target === undefined ? "{}" : JSON.stringify(target));
    }
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `No such container: ${args.at(-1)}` };
      const box = found[1], format = args[args.indexOf("--format") + 1]!;
      if (format === ID_FORMAT) return ok(JSON.stringify({ id: box.id, labels: box.labels }));
      if (format === CONTAINER_IDENTITY) {
        return ok(JSON.stringify({
          id: box.id,
          image: box.labels[LABELS.revision] === undefined ? null : `sha256:${imageIdOf(NAMES.image(Number(box.labels[LABELS.revision])))}`,
          labels: box.labels
        }));
      }
      if (format.includes("json .State")) {
        return ok(JSON.stringify({
          Running: box.running, Status: box.running ? "running" : "exited",
          ExitCode: 0, FinishedAt: box.running ? "0001-01-01T00:00:00Z" : "2026-11-20T00:00:00Z"
        }));
      }
      if (format.includes("RestartPolicy")) return ok(box.policy);
      if (format.includes(".State.Status")) return ok(box.running ? "running" : "exited");
      return ok(String(box.running));
    }
    if (args[0] === "stop" && found) {
      if (hooks.refuseStop === true && !found[1].front) return { code: 1, stdout: "", stderr: "stop refused" };
      found[1].running = false;
    }
    if (args[0] === "start" && found) {
      if (found[1].front && hooks.failFrontStart !== undefined) return { code: 1, stdout: "", stderr: hooks.failFrontStart };
      if (found[1].front && [...boxes.values()].some(box => box.running && box !== found[1] && box.port === found[1].port)) {
        return { code: 1, stdout: "", stderr: `Bind for 127.0.0.1:${found[1].port} failed: port is already allocated` };
      }
      found[1].running = true;
      if (found[1].front) target = found[1].state === undefined ? undefined : stateTargets.get(found[1].state);
      else control.started(found[1].args, found[1].id, found[1].options);
    }
    if (args[0] === "update" && found && args.includes("--restart")) found[1].policy = args[args.indexOf("--restart") + 1]!;
    if (args[0] === "rm" && found) boxes.delete(found[0]);
    if (args[0] === "rename" && found) { boxes.delete(found[0]); boxes.set(args[2]!, found[1]); }
    return ok();
  };
  docker = loopbackGateFake(docker);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("front cutover takeover failure wording", () => {
  it("drops a trailing period from the failure cause when the previous revision still serves", async () => {
    await twoRevisions();
    healthError.set(3, "The server stopped before it was healthy.");
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/did not take over \([^)]*[^.]\)/);
    expect(message).not.toContain(".).");
    expect(message).toContain(
      `Revision 3 of ${NAME} did not take over (The server stopped before it was healthy). Revision 2 still serves at admission generation `
    );
  });

  it("drops a trailing period from the failure cause when the cutover needs reconciliation", async () => {
    await twoRevisions();
    healthError.set(3, "The server stopped before it was healthy.");
    hooks.refuseStop = true;
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/did not take over \([^)]*[^.]\)/);
    expect(message).not.toContain(".).");
    expect(message).not.toContain(".)");
    expect(message).toContain(
      `Revision 3 of ${NAME} did not take over (The server stopped before it was healthy); the cutover needs reconciliation:`
    );
  });

  it("drops a trailing period from the failure cause when a handed-off change removes the front", async () => {
    await launch({ env: { WALK_COLOR: "blue" } });
    hooks.failFrontStart = "front could not start.";
    const failure = await changeLocalDockerEnv({
      projectPath: root, name: NAME, docker, healthTimeoutMs: 0, portReleaseMs: 300, set: { WALK_COLOR: "green" }
    }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/did not take over \([^)]*[^.]\)/);
    expect(message).not.toContain(".).");
    expect(message).not.toContain(".)");
    expect(message).toContain(
      `Revision 2 of ${NAME} did not take over (The front of ${NAME} did not start on port ${USER_PORT}: front could not start); the deployment's front was removed.`
    );
  });

  it("leaves a failure cause without a trailing period unchanged", async () => {
    await twoRevisions();
    healthError.set(3, "The server stopped before it was healthy");
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toMatch(/did not take over \([^)]*[^.]\)/);
    expect(message).not.toContain(".).");
    expect(message).toContain(
      `Revision 3 of ${NAME} did not take over (The server stopped before it was healthy). Revision 2 still serves at admission generation `
    );
  });

  it("drops only one trailing period when the failure cause ends with multiple periods", async () => {
    await twoRevisions();
    healthError.set(3, "The server stopped before it was healthy..");
    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain(
      `Revision 3 of ${NAME} did not take over (The server stopped before it was healthy.). Revision 2 still serves at admission generation `
    );
  });
});
