// A managed local deploy gives every revision container the digest of the code it runs (OMEGA_DEPLOY_REVISION_DIGEST), so work a
// managed revision queues can be adopted by a later revision of the same code. Deterministic Docker/control simulation: the
// project is really bundled; Docker, the image build and the control endpoint are scripted (harness of managed-identical-repeat).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployLocalDocker, rollbackLocalDocker, scaleLocalDocker, type LocalDockerDeployOptions } from "./local-docker.js";
import type { DockerCallOptions, DockerRunner } from "./docker-runner.js";
import { RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { LABELS, readLocalRecord } from "./local-record.js";
import { waitForHealth } from "./health-wait.js";
import { recordedRevisionDigest, revisionCodeDigest } from "./revision-digest.js";
import { controlExecFake } from "./testing/control-exec-fake.js";
import { createHash as ownerHash } from "node:crypto";
import { realpathSync as ownerRealpath } from "node:fs";
import { loopbackGateFake } from "./testing/loopback-gate-fake.js";
/** The owner label a deployment's built image carries: the sha256 of the project's real path (local-images.ts buildLabels). */
const ownerOf = (project: string): string => ownerHash("sha256").update(ownerRealpath(project)).digest("hex");

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));
vi.mock("./local-images.js", () => ({
  buildProjectImage: vi.fn(async () => undefined), ensureDependencyImage: vi.fn(), projectBuildArgs: vi.fn(), relabelImage: vi.fn(async () => undefined),
  readImageSbom: vi.fn(async () => ({ file: "/fixture/sbom.json", sha256: "a".repeat(64), runtimePackages: 1, projectPackages: 0 }))
}));
vi.mock("./local-docker-ops.js", async (original) => ({
  ...await original<typeof import("./local-docker-ops.js")>(),
  // The owner the real check derives (sha256 of the project's real path), so the containers carry the owner label the ownership proof reads.
  assertLocalNamespaceOwner: vi.fn(async (_docker: unknown, projectRoot: string) => ownerOf(projectRoot)), existingRevisions: vi.fn(async () => []),
  pruneUntaggedImages: vi.fn(async () => undefined)
}));
const NAME = "fixture", DIGEST_ENV = "OMEGA_DEPLOY_REVISION_DIGEST", DIGEST = /^sha256:[0-9a-f]{64}$/;
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
let root: string;
let control: ReturnType<typeof controlExecFake>;
let docker: DockerRunner;
let calls: string[][];
let containers: Map<string, { id: string; running: boolean; args: readonly string[]; options: DockerCallOptions }>;
let serial: number;
const ok = { code: 0, stdout: "", stderr: "" };
/** The labels a `docker run` gave its container (every `--label key=value`), as Docker reports them back. */
const labelsOf = (args: readonly string[]): Record<string, string> => Object.fromEntries(
  args.flatMap((arg, index) => args[index - 1] === "--label" && arg.includes("=") ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] as const] : []));
/** A scripted image's Docker id: the sha256 of its reference. */
const imageIdOf = (reference: string): string => `sha256:${ownerHash("sha256").update(reference).digest("hex")}`;
const generation = () => readLocalRecord(root, NAME)?.managed?.receipt.committedAdmissionGeneration ?? 0;
const managed = (port: number, extra: Partial<LocalDockerDeployOptions> = {}): LocalDockerDeployOptions => ({ projectPath: root, name: NAME, port, docker,
  managedRevision: { expectedAdmissionGeneration: generation() }, ...extra });
const deploy = (port: number, extra: Partial<LocalDockerDeployOptions> = {}) => deployLocalDocker(managed(port, extra));
const runs = () => calls.filter(args => args[0] === "run" && args.includes("--detach"));
/** Every `--env NAME=value` of a `docker run` call, by name. */
const envOf = (args: readonly string[]) => args.flatMap((arg, index) => args[index - 1] === "--env" && arg.includes("=") ? [[arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] as const] : []);
const digestsOf = (args: readonly string[]) => envOf(args).filter(([name]) => name === DIGEST_ENV).map(([, value]) => value);
/** The digest the revision's container was started with. */
const digestOfRun = (index: number): string => {
  const found = digestsOf(runs()[index]!);
  expect(found, `run ${index} carries exactly one ${DIGEST_ENV}`).toHaveLength(1);
  return found[0]!;
};
beforeEach(async () => {
  vi.clearAllMocks();
  // The records this file's deploys write are signed (secrets MAC) under a test key, never the user's ~/.omega key file.
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", "5".repeat(64)); vi.stubEnv("OMEGA_HOME", "");
  vi.mocked(waitForHealth).mockReset().mockResolvedValue({ status: "ok" } as never);
  await mkdir(SCRATCH, { recursive: true });
  root = await mkdtemp(path.join(SCRATCH, "managed-digest-"));
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ name: "fixture", entries: [], bridge: {
    image: `registry.example.invalid/team/agent@sha256:${"0".repeat(64)}`, command: ["/opt/container-go/bridge"] } }));
  control = controlExecFake(); calls = []; containers = new Map(); serial = 0;
  docker = async (args, options) => {
    calls.push([...args]);
    if (args[0] === "exec") return control.exec(args, options);
    if (args[0] === "image" && args[1] === "inspect") {
      const format = args[args.indexOf("--format") + 1];
      // A built project image carries the labels its record names; the runtime image carries the runtime's.
      const recorded = readLocalRecord(root, NAME)?.revisions.find(item => item.image === args.at(-1));
      const imageLabels = recorded === undefined ? undefined :
        { [LABELS.bundle]: recorded.bundleSha256, [LABELS.revision]: String(recorded.revision), [LABELS.name]: NAME, [LABELS.prefix]: "omega-deploy", [LABELS.owner]: ownerOf(root) };
      if (format === "{{json .Config.Labels}}" && imageLabels !== undefined) return { ...ok, stdout: JSON.stringify(imageLabels) };
      // The ownership proof's identity read (local-docker-proof.ts): Docker's image id beside the same labels.
      if (format?.includes('"id":{{json .Id}}') && imageLabels !== undefined) return { ...ok, stdout: JSON.stringify({ id: imageIdOf(recorded!.image), labels: imageLabels }) };
      return { ...ok, stdout: JSON.stringify([{ Id: "runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: "7" }, Env: ["NODE_VERSION=22.23.3"] } }]) };
    }
    if (args[0] === "volume" && args[1] === "ls") return ok;
    if (args[0] === "run" && args.includes("--detach")) {
      const id = (++serial).toString(16).padStart(64, "0");
      const runOptions = { ...options };
      containers.set(args[args.indexOf("--name") + 1]!, { id, running: true, args, options: runOptions });
      control.started(args, id, runOptions);
      return { ...ok, stdout: id };
    }
    const found = [...containers].find(([name, item]) => name === args.at(-1) || item.id === args.at(-1));
    if (args[0] === "container" && args[1] === "inspect") {
      if (!found) return { code: 1, stdout: "", stderr: "No such container" };
      const format = args[args.indexOf("--format") + 1]!;
      if (format === "{{json .Config.Env}}") return { ...ok, stdout: JSON.stringify(["OMEGA_SERVE_TOKEN=sha256:fixture-digest"]) };
      if (format.includes(".Id")) {
        // The container's own labels (from its run) and the image it was made from, as Docker's image id (the ownership proof compares the two).
        const labels = labelsOf(found[1].args), image = readLocalRecord(root, NAME)?.revisions.find(entry => String(entry.revision) === labels[LABELS.revision])?.image;
        return { ...ok, stdout: JSON.stringify({ id: found[1].id, image: image === undefined ? undefined : imageIdOf(image), labels }) };
      }
      return { ...ok, stdout: String(found[1].running) };
    }
    if (args[0] === "stop" && found) found[1].running = false;
    if (args[0] === "start" && found) { found[1].running = true; control.started(found[1].args, found[1].id, found[1].options); }
    if (args[0] === "rm" && found) containers.delete(found[0]);
    return ok;
  };
  docker = loopbackGateFake(docker);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ entries: [{ id: "greet", status: "ready", loadError: null }] }));
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

describe("the revision digest of a managed local deploy", () => {
  it("a managed local deploy sets OMEGA_DEPLOY_REVISION_DIGEST on the revision container to a sha256 digest of its code", async () => {
    expect((await deploy(18461, { env: { GREETING: "one" } })).revision).toBe(1);
    expect(runs()).toHaveLength(1);
    expect(digestOfRun(0)).toMatch(DIGEST);
    // The digest is a plain setting of the container: neither a secret (never taken from the docker process's environment) nor a recorded setting.
    expect(runs()[0]).not.toContain(DIGEST_ENV);
    expect(readLocalRecord(root, NAME)?.revisions[0]?.environment).toEqual({ env: { GREETING: "one" }, secrets: [] });
    // Nothing else about the container's environment changed (beside the revision's own stamp, which every revision's run states,
    // the declared bridge env list, and the deploy-set A2A card origin, OMEGA_DEPLOY_PUBLIC_ORIGIN).
    expect(envOf(runs()[0]!).map(([name]) => name).sort()).toEqual([
      "GREETING",
      "OMEGA_BRIDGE_DEPLOY_DECLARED_ENV",
      "OMEGA_DEPLOY_PUBLIC_ORIGIN",
      "OMEGA_DEPLOY_REVISION",
      DIGEST_ENV
    ]);
  });

  it("a setting named OMEGA_DEPLOY_REVISION_DIGEST never overrides the digest the deploy computed", async () => {
    await deploy(18461);
    const computed = digestOfRun(0);
    calls.length = 0;
    await deploy(18462, { env: { [DIGEST_ENV]: `sha256:${"f".repeat(64)}` } });
    expect(digestsOf(runs()[0]!).at(-1)).toBe(computed);
  });

  it("an unmanaged local deploy does not set a revision digest", async () => {
    await deployLocalDocker({ projectPath: root, name: NAME, port: 18461, docker, env: { GREETING: "one" } });
    expect(runs()).toHaveLength(1);
    expect(digestsOf(runs()[0]!)).toEqual([]);
  });

  it("two revisions of the same code share the digest, and a code change changes it", async () => {
    await deploy(18461, { env: { GREETING: "one" } });
    await deploy(18462, { env: { GREETING: "two" } }); // same code, other settings: a new revision
    expect(runs()).toHaveLength(2);
    expect(readLocalRecord(root, NAME)?.current).toBe(2);
    const first = digestOfRun(0), second = digestOfRun(1);
    expect(first).toMatch(DIGEST);
    expect(second).toBe(first);
    await writeFile(path.join(root, "extra-entry.txt"), "different code\n");
    await deploy(18463, { env: { GREETING: "two" } });
    expect(readLocalRecord(root, NAME)?.current).toBe(3);
    const third = digestOfRun(2);
    expect(third).toMatch(DIGEST);
    expect(third).not.toBe(first);
  });

  it("a different build command changes the digest: the same files build different code", async () => {
    await deploy(18461);
    await deploy(18462, { buildOverrides: { command: ["make", "bundle"] } });
    expect(digestOfRun(1)).not.toBe(digestOfRun(0));
  });

  it("a rollback serves the digest its revision was deployed with", async () => {
    await deploy(18461);
    await writeFile(path.join(root, "extra-entry.txt"), "different code\n");
    await deploy(18462);
    const [first, second] = [digestOfRun(0), digestOfRun(1)];
    expect(second).not.toBe(first);
    calls.length = 0;
    const back = await rollbackLocalDocker({ ...managed(18463), revision: 1 });
    // A new revision (3) serving revision 1's image, with its digest.
    expect(back.revision).toBe(3);
    expect(runs()).toHaveLength(1);
    expect(digestOfRun(0)).toBe(first);
  });

  it("a scale serves the live revision's digest with its new limits", async () => {
    await deploy(18461);
    const live = digestOfRun(0);
    calls.length = 0;
    const scaled = await scaleLocalDocker({ ...managed(18462), memory: "512m" });
    expect(scaled.revision).toBe(2);
    expect(runs()).toHaveLength(1);
    expect(digestOfRun(0)).toBe(live);
  });

  it("a revision recorded before the digest existed is rolled back without one", async () => {
    await deploy(18461);
    const file = path.join(root, ".omega", "deploy", "local", NAME, "deployment.json");
    const { readFileSync, writeFileSync } = await import("node:fs");
    const record = JSON.parse(readFileSync(file, "utf8"));
    delete record.revisions[0].codeDigest; // a revision recorded before the digest existed
    writeFileSync(file, JSON.stringify(record));
    await writeFile(path.join(root, "extra-entry.txt"), "different code\n");
    await deploy(18462);
    calls.length = 0;
    await rollbackLocalDocker({ ...managed(18463), revision: 1 });
    expect(runs()).toHaveLength(1);
    expect(digestsOf(runs()[0]!)).toEqual([]);
  });
});

describe("revisionCodeDigest", () => {
  const code = { contentSha256: "a".repeat(64), runtimeId: `sha256:${"b".repeat(64)}` };
  it("is a sha256 digest that equal code shares and any part of the code changes", () => {
    const digest = revisionCodeDigest(code);
    expect(digest).toMatch(DIGEST);
    expect(revisionCodeDigest({ ...code })).toBe(digest);
    const others = [{ ...code, contentSha256: "c".repeat(64) }, { ...code, runtimeId: `sha256:${"d".repeat(64)}` }, { ...code, dependencyKey: "e".repeat(64) },
      { ...code, buildCommand: ["make"] }, { ...code, customerImage: `registry.example.invalid/team/agent@sha256:${"0".repeat(64)}` }].map(revisionCodeDigest);
    expect(new Set([digest, ...others]).size).toBe(others.length + 1);
  });
  it("tells a build command's arguments apart from one argument holding them", () => {
    expect(revisionCodeDigest({ ...code, buildCommand: ["make", "bundle"] })).not.toBe(revisionCodeDigest({ ...code, buildCommand: ["make bundle"] }));
    expect(revisionCodeDigest({ ...code, buildCommand: [] })).not.toBe(revisionCodeDigest(code));
  });
  it("reads a recorded digest only when it is an own, well-formed one", () => {
    const digest = revisionCodeDigest(code);
    expect(recordedRevisionDigest({ codeDigest: digest })).toBe(digest);
    for (const value of [undefined, "", "sha256:abc", digest.toUpperCase(), 7, null]) expect(recordedRevisionDigest({ codeDigest: value })).toBeUndefined();
    expect(recordedRevisionDigest(Object.create({ codeDigest: digest }))).toBeUndefined();
  });
});
