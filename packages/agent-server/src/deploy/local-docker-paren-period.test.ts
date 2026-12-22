// follow-up: four deploy messages interpolate an error inside parentheses followed by a period or semicolon;
// drop one trailing period from the interpolated error message so a cause ending in "." never reads ".)".
// Deterministic Docker/control simulation (minimal harness copied from managed-same-port-rollback.test.ts).
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { waitForHealth } from "./health-wait.js";
import { deployLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import { LABELS, LocalDeployError, readLocalRecord, writeLocalRecord } from "./local-record.js";
import { controlExecFake } from "./testing/control-exec-fake.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, root: string) => createHash("sha256").update(realpathSync(root)).digest("hex")),
  existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));

const NAME = "fixture";
const OLD = `omega-deploy-${NAME}-r1`;
const FRONT = `omega-deploy-${NAME}-front`;
const FRONT_ID = "f".repeat(64);
const FRONT_STATE_VOLUME = `omega-deploy-${NAME}-front-state`;
const imageIdOf = (ref: string) => `sha256:${createHash("sha256").update(ref).digest("hex")}`;
const ID = (n: number) => n.toString(16).padStart(64, "0");
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const ok = { code: 0, stdout: "", stderr: "" };
const runLabels = (args: readonly string[]) => Object.fromEntries(args.flatMap((arg, i) => {
  if (args[i - 1] !== "--label") return [];
  const at = arg.indexOf("=");
  return [[arg.slice(0, at), arg.slice(at + 1)]];
}));

let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let serial: number;
let stopIgnored: boolean;
let failDiscard: string | undefined;
let failFrontRetarget: boolean;
let frontVolumeLabels: Record<string, string> | undefined;

const launch = (port = 18451, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker({
  projectPath: root, name: NAME, port, docker, healthTimeoutMs: 0,
  managedRevision: { expectedAdmissionGeneration: readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0 },
  ...extra
});

async function setupFrontActivationFailure() {
  await launch();
  const base = readLocalRecord(root, NAME)!;
  writeLocalRecord(root, {
    ...base,
    front: { containerId: FRONT_ID, network: `omega-deploy-${NAME}-net`, generation: 1, targetRevision: 1 }
  }, base.generation!);
  containers.set(FRONT, {
    id: FRONT_ID,
    running: true,
    args: ["--label", "org.omega.deploy.role=front"],
    options: {}
  });
  failFrontRetarget = true;
  control.hooks.activate = async id => {
    if (id === ID(2)) {
      containers.get(`omega-deploy-${NAME}-r2`)!.running = false;
      throw new Error("Activate transport lost");
    }
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64));
  stopIgnored = false;
  failDiscard = undefined;
  failFrontRetarget = false;
  frontVolumeLabels = undefined;
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "paren-period-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  control = controlExecFake();
  containers = new Map();
  serial = 0;
  docker = async (args, options) => {
    if (args[0] === "exec") {
      if (args[1] === FRONT_ID) return { ...ok, stdout: "{}" };
      if (args[4] === FRONT_ID) {
        return failFrontRetarget
          ? { code: 1, stdout: "", stderr: "front retarget failed" }
          : { ...ok, stdout: JSON.stringify({ ok: true, generation: 1 }) };
      }
      const target = [...containers.values()].find(item => item.id === args[4]);
      if (!target || !target.running) return { code: 1, stdout: "", stderr: "container is not running" };
      return control.exec(args, options);
    }
    if (args[0] === "volume" && args[1] === "create" && args.at(-1) === FRONT_STATE_VOLUME) {
      frontVolumeLabels = runLabels(args);
      return ok;
    }
    if (args[0] === "volume" && args[1] === "inspect" && args.at(-1) === FRONT_STATE_VOLUME) {
      if (frontVolumeLabels === undefined) return { code: 1, stdout: "", stderr: `No such volume: ${FRONT_STATE_VOLUME}` };
      return { ...ok, stdout: JSON.stringify({ createdAt: "2026-01-01T00:00:00Z", labels: frontVolumeLabels }) };
    }
    if (args[0] === "run" && args.includes("--rm") && !args.includes("--detach") &&
        args.at(-2) === "discard" && args.at(-1) === "/data" && failDiscard !== undefined) {
      return { code: 1, stdout: "", stderr: failDiscard };
    }
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1)!, format = args.includes("--format") ? args[args.indexOf("--format") + 1]! : "";
      const entry = readLocalRecord(root, NAME)?.revisions.find(item => item.image === ref && ref === `omega-deploy-${NAME}:r${item.revision}`);
      const built = entry === undefined ? undefined : {
        [LABELS.managed]: "local-docker", [LABELS.bundle]: entry.bundleSha256, [LABELS.revision]: String(entry.revision),
        [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex")
      };
      if (built !== undefined && format.includes(".Config.Labels")) {
        return { ...ok, stdout: format.includes(".Id") ? JSON.stringify({ id: imageIdOf(ref), labels: built }) : JSON.stringify(built) };
      }
    }
    if (args[0] === "image" && args[1] === "inspect") {
      return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: {
        Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"]
      } }]) };
    }
    if (args[0] === "run" && args.includes("--detach")) {
      const id = ID(++serial);
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    if (args[0] === "rename") {
      const from = [...containers].find(([name, item]) => name === args[1] || item.id === args[1]);
      if (from) { containers.delete(from[0]); containers.set(args[2]!, from[1]); }
      return ok;
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: `No such container: ${args.at(-1)}` };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["GREETING=original", "OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      const item = found[1];
      return {
        ...ok,
        stdout: format.includes(".Id")
          ? JSON.stringify({ id: item.id, image: imageIdOf(item.args.find(arg => arg.startsWith(`omega-deploy-${NAME}:r`)) ?? ""), labels: runLabels(item.args) })
          : format.includes("json .State")
            ? JSON.stringify({ Running: item.running, Status: item.running ? "running" : "exited",
              ExitCode: 1, FinishedAt: item.running ? "0001-01-01T00:00:00Z" : "2026-01-01T00:00:00Z" })
            : String(item.running)
      };
    }
    if (args[0] === "stop" && found) { if (!stopIgnored) found[1].running = false; }
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("parenthesized error wording without trailing period before )", () => {
  it("strips one trailing period when restarting a stopped live revision fails", async () => {
    await launch();
    containers.get(OLD)!.running = false;
    stopIgnored = true;
    vi.mocked(waitForHealth).mockRejectedValueOnce(new Error("Candidate is unhealthy"));

    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalDeployError);
    const message = (failure as Error).message;
    expect(message).toContain("could not be restarted (");
    expect(message).not.toContain(".)");
    expect(message).toContain(
      `Revision 1 of ${NAME} was not running and could not be restarted (Bootstrap outcome unknown; container retained for reconciliation). Deploy again once the port is free.`
    );
  });

  it("drops only one trailing period when the restart failure ends with multiple periods", async () => {
    await launch();
    containers.get(OLD)!.running = false;
    vi.mocked(waitForHealth).mockRejectedValue(new Error("Health check timed out.."));

    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalDeployError);
    const message = (failure as Error).message;
    expect(message).toContain(
      `Revision 1 of ${NAME} was not running and could not be restarted (Health check timed out.). Deploy again once the port is free.`
    );
  });

  it("strips one trailing period when discarding the adoption store copy fails", async () => {
    await deployLocalDocker({ projectPath: root, name: NAME, port: 18451, docker, healthTimeoutMs: 0 });
    const logs: string[] = [];
    failDiscard = "remove copy failed.";

    await launch(18451, { log: line => logs.push(line) });
    const warning = logs.find(line => line.includes("could not be removed ("));
    expect(warning).toBeDefined();
    expect(warning).not.toContain(".)");
    expect(warning).toContain(
      "Warning: revision 2 is live; the copy of the old store could not be removed (docker run --rm failed (exit 1): remove copy failed). Remove .omega-adoption-store-copy"
    );
  });

  it("strips one trailing period when settling the front fails after activation recovery", async () => {
    await setupFrontActivationFailure();

    const failure = await launch().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(LocalDeployError);
    const message = (failure as Error).message;
    expect(message).toContain("its front could not be settled (");
    expect(message).not.toContain(".)");
    expect(message).toContain(
      "Managed cutover needs reconciliation; revision 1 holds authority again but its front could not be settled (Front retarget refused or unconfirmed; reconcile its target before cleanup)."
    );
  });

  it("strips one trailing period when settling the front fails while recovering a pending cutover", async () => {
    await setupFrontActivationFailure();
    await launch().then(() => undefined, () => undefined);
    expect(readLocalRecord(root, NAME)?.pendingCutover).toBeDefined();

    const recovery = await launch().then(() => undefined, (error: unknown) => error);
    expect(recovery).toBeInstanceOf(LocalDeployError);
    const message = (recovery as Error).message;
    expect(message).toContain("its front could not be settled (");
    expect(message).not.toContain(".)");
    expect(message).toContain(
      "Pending cutover returned to revision 1, but its front could not be settled (Front retarget refused or unconfirmed; reconcile its target before cleanup); deploy again to retry."
    );
  });
});
