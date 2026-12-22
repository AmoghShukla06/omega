// `omega deploy build --tag <ref>` against a scripted docker (no Docker needed). It builds the image
// `omega deploy --local-docker` would run (the same project check, bundle, runtime, dependencies and project
// Dockerfile) under the caller's tag, prints the tag, the image ID and the bundle digest, starts no container and
// writes no deployment record or token. The image is the caller's: it is labelled as built from the deployment,
// never with the labels teardown --local-docker selects by, and its dependency image is tagged outside every local
// deployment's repository. It refuses what `omega deploy` refuses, with the same words (a local deployment's
// record included), and the Dockerfile and build context it builds are the ones `omega deploy dockerfile` writes.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp } from "./deploy-command.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  spawnDocker: vi.fn()
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("../../agent-server/src/deploy/deps/fixtures/", import.meta.url));
const TAG = "registry.example.com/team/agent:1.0";
const OK: server.DockerResult = { code: 0, stdout: "", stderr: "" };
/** What a build context may hold: the project image's files and the dependency image's. */
const CONTEXT_FILES = ["Dockerfile", "project.tar.gz", "omega-sbom.mjs", "stages/node/package.json", "stages/node/package-lock.json"];
/** The label a built image carries in place of a deployment's own. */
const BUILT_FROM = "org.omega.deploy.built-from";
/** A Dockerfile's LABEL instructions, one per line. */
const labelLines = (dockerfile: string) => dockerfile.split("\n").filter((line) => line.startsWith("LABEL ")).join("\n");

interface FakeImage { readonly id?: string; readonly labels: Readonly<Record<string, string>> }
interface Call { readonly args: readonly string[]; readonly context?: Readonly<Record<string, Buffer>> }

const RUNTIME: FakeImage = {
  id: "sha256:runtime", labels: { [server.RUNTIME_IMAGE_LABEL]: "serve", [server.RUNTIME_CONTRACT_LABEL]: server.RUNTIME_CONTRACT }
};

/**
 * A docker that keeps what it builds: a build records its context's files and tags an image whose labels are the
 * Dockerfile's; `image inspect` answers as Docker does (JSON, or a --format of the ID or of the dependency key label).
 */
function scriptedDocker(calls: Call[], images: Map<string, FakeImage>): server.DockerRunner {
  return async (args) => {
    if (args[0] === "build") {
      const directory = args.at(-1)!;
      const context: Record<string, Buffer> = {};
      for (const file of CONTEXT_FILES) if (existsSync(path.join(directory, file))) context[file] = readFileSync(path.join(directory, file));
      calls.push({ args: [...args], context });
      const labels: Record<string, string> = {};
      for (const match of (context.Dockerfile ?? Buffer.alloc(0)).toString("utf8").matchAll(/([a-z0-9.-]+)="([^"]*)"/g)) labels[match[1]!] = match[2]!;
      images.set(args[args.indexOf("--tag") + 1]!, { id: `sha256:${createHash("sha256").update(directory).digest("hex")}`, labels });
      return OK;
    }
    calls.push({ args: [...args] });
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const image = images.get(ref);
      if (image === undefined) return { code: 1, stdout: "[]\n", stderr: `Error response from daemon: No such image: ${ref}\n` };
      const at = args.indexOf("--format");
      if (at < 0) {
        const inspected = { ...(image.id === undefined ? {} : { Id: image.id }), Config: { Labels: image.labels, Env: ["NODE_VERSION=22.23.3"] } };
        return { ...OK, stdout: `${JSON.stringify([inspected])}\n` };
      }
      return { ...OK, stdout: `${args[at + 1] === "{{.Id}}" ? image.id ?? "" : image.labels[server.DEPENDENCY_KEY_LABEL] ?? ""}\n` };
    }
    return OK;
  };
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

let root: string;
let project: string;
let calls: Call[];
let images: Map<string, FakeImage>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deploy-build-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  calls = [];
  images = new Map([[server.DEFAULT_RUNTIME_IMAGE, RUNTIME]]);
  vi.mocked(server.spawnDocker).mockReturnValue(scriptedDocker(calls, images));
});

afterEach(async () => {
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

const builds = () => calls.filter((call) => call.args[0] === "build");
const tagOf = (call: Call) => call.args[call.args.indexOf("--tag") + 1]!;
/** Calls that would start, run or attach to a container, or create a volume for one. */
const containerCalls = () => calls.filter(({ args }) => ["run", "create", "start", "exec", "attach", "volume", "compose"].includes(args[0] ?? "") ||
  (args[0] === "container" && ["run", "create", "start", "exec", "attach"].includes(args[1] ?? "")));

async function withNpmDependencies(): Promise<void> {
  await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
}

/** The record an earlier `omega deploy --local-docker` of the project left, with the prefix and Studio setting given. */
async function writeLocalRecord(fields: { readonly prefix: string; readonly studio: boolean }): Promise<void> {
  const directory = path.join(project, ".omega", "deploy", "local", "serve-fixture");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "deployment.json"), `${JSON.stringify({
    schema: "omega-local-deployment/1", name: "serve-fixture", prefix: fields.prefix, port: 4242, volume: `${fields.prefix}-serve-fixture-data`,
    studio: fields.studio, current: null, revisions: []
  }, null, 2)}\n`);
}

describe("omega deploy build --tag", () => {
  it("builds the image --local-docker would run under the tag, and prints the tag, the image id and the bundle digest", async () => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    expect(builds()).toHaveLength(1);
    const build = builds()[0]!;
    // The same `docker build` arguments a local deploy uses: a tag and the context, no --label.
    expect(build.args).toEqual(server.projectBuildArgs(TAG, build.args.at(-1)!));
    const dockerfile = build.context!.Dockerfile!.toString("utf8");
    const digest = createHash("sha256").update(build.context!["project.tar.gz"]!).digest("hex");
    const instructions = dockerfile.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(instructions[0]).toBe(`FROM ${server.DEFAULT_RUNTIME_IMAGE}`);
    // Labelled as built from the deployment, with its bundle's digest, and never with the labels teardown
    // --local-docker selects a deployment's containers and images by: the image, and what runs from it, is the caller's.
    expect(instructions[1]).toMatch(/^LABEL /);
    for (const [key, value] of [[BUILT_FROM, "serve-fixture"], [server.LABELS.bundle, digest]]) {
      expect(instructions[1]).toContain(`${key}="${value}"`);
    }
    for (const key of [server.LABELS.managed, server.LABELS.prefix, server.LABELS.name]) expect(dockerfile).not.toContain(`${key}=`);
    expect(dockerfile).toContain("ENV OMEGA_DEPLOY_NAME=serve-fixture OMEGA_DEPLOY_REVISION=1");
    expect(dockerfile).toContain("\"--studio\"");
    expect(build.context!["omega-sbom.mjs"]?.toString("utf8")).toBe(server.SBOM_COLLECTOR);
    const imageId = images.get(TAG)!.id!;
    expect(c.out[0]).toBe(`Building serve-fixture as ${TAG}`);
    expect(c.out).toContain(`Built ${TAG}`);
    expect(c.out).toContain(`  Image id        ${imageId}`);
    expect(c.out.join("\n")).toContain(`sha256 ${digest}`);
  });

  it("--json prints only {tag, imageId, bundleDigest}, and the digest is the one omega deploy bundle prints", async () => {
    const c = capture();
    expect(await deployCommand(["build", "--project", project, "--tag", TAG, "--json"], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    expect(c.out).toHaveLength(1);
    const printed = JSON.parse(c.out[0]!) as Record<string, unknown>;
    expect(Object.keys(printed)).toEqual(["tag", "imageId", "bundleDigest"]);
    const digest = createHash("sha256").update(builds()[0]!.context!["project.tar.gz"]!).digest("hex");
    expect(printed).toEqual({ tag: TAG, imageId: images.get(TAG)!.id, bundleDigest: digest });
    const bundled = capture();
    expect(await deployCommand(["bundle", "--project", project, "--out", path.join(root, "project.tar.gz"), "--json"], bundled.io)).toBe(0);
    expect(printed.bundleDigest).toBe((JSON.parse(bundled.out.join("\n")) as { sha256: string }).sha256);
  });

  it("starts no container, creates no volume, passes no --label and writes no deployment record or token", async () => {
    await withNpmDependencies();
    expect(await deployCommand(["build", "--tag", TAG, project], capture().io)).toBe(0);
    expect(builds()).toHaveLength(2);
    expect(containerCalls()).toEqual([]);
    expect(calls.flatMap((call) => call.args)).not.toContain("--label");
    const record = path.join(project, ".omega", "deploy", "local", "serve-fixture");
    expect(existsSync(path.join(record, "deployment.json"))).toBe(false);
    expect(existsSync(path.join(record, "token"))).toBe(false);
    // Neither the dependency image nor the project image built FROM it (which inherits its labels) carries the
    // labels teardown --local-docker selects by.
    for (const build of builds()) {
      const labels = labelLines(build.context!.Dockerfile!.toString("utf8"));
      expect(labels, tagOf(build)).toContain(`${BUILT_FROM}="serve-fixture"`);
      for (const key of [server.LABELS.managed, server.LABELS.prefix, server.LABELS.name]) expect(labels, tagOf(build)).not.toContain(`${key}=`);
    }
  });

  it("builds FROM the dependency image the project's lockfile keys, as --local-docker does", async () => {
    await withNpmDependencies();
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], c.io)).toBe(0);
    const [dependencies, image] = builds();
    const depsTag = tagOf(dependencies!);
    // Outside every local deployment's repository, so no local deploy's clean-up removes it.
    expect(depsTag).toMatch(/^serve-fixture-deps:[0-9a-f]{16}$/);
    expect(dependencies!.context!["stages/node/package-lock.json"]).toBeDefined();
    expect(image!.args).toEqual(server.projectBuildArgs(TAG, image!.args.at(-1)!));
    expect(image!.context!.Dockerfile!.toString("utf8").split("\n").find((line) => line.startsWith("FROM "))).toBe(`FROM ${depsTag}`);
    expect(c.out).toContain(`  FROM            ${depsTag}`);
  });

  it.each(["agent", "agent:1.0", TAG, "localhost:5000/team/agent:dev", "team/my_agent__x:v1.2-rc.1"])("takes --tag %s", async (tag) => {
    expect(await deployCommand(["build", "--tag", tag, "--project", project, "--json"], capture().io)).toBe(0);
    expect(builds()).toHaveLength(1);
    expect(tagOf(builds()[0]!)).toBe(tag);
  });

  it("needs one valid --tag, and refuses a bad one before reading the project or calling docker", async () => {
    const usage = "--tag takes an image name with an optional registry host and tag";
    const cases: Array<readonly [readonly string[], string]> = [
      [["build", "--project", project], "omega deploy build needs --tag <ref>"],
      [["build", "--tag", TAG, "--tag", "agent:2", "--project", project], "--tag is given more than once"],
      [["build", "--tag", "--project", project], "--tag requires a value"],
      ...["Team/Agent", "agent:", `agent@sha256:${"a".repeat(64)}`, "-agent", "agent 1", "/agent", "agent:1.0:2", ":1.0", ""]
        .map((tag) => [["build", "--tag", tag, "--project", project], usage] as const)
    ];
    for (const [args, message] of cases) {
      const c = capture();
      expect(await deployCommand(args, c.io), args.join(" ")).toBe(1);
      expect(c.out, args.join(" ")).toEqual([]);
      expect(c.err.join("\n"), args.join(" ")).toContain(message);
    }
    expect(calls).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  const MANAGED = "--tag names an image omega deploy uses itself";
  const REVISION = "r<N> tags are reserved for local deployments' revisions";
  it.each([
    [server.DEFAULT_RUNTIME_IMAGE, "", MANAGED],
    [`${server.DEFAULT_RUNTIME_IMAGE}-node24`, "", MANAGED],
    ["omega-serve-runtime", "", MANAGED],
    ["omega-deploy-serve-fixture:r1", "", MANAGED],
    ["omega-deploy-serve-fixture", "", MANAGED],
    // Another local deployment's images: any repository under the prefix in use, or under the default one.
    ["omega-deploy-billing:r3", "", MANAGED],
    ["omega-deploy-billing:1.0", "", MANAGED],
    ["docker.io/library/omega-deploy-billing:1.0", "", MANAGED],
    ["team-billing:1.0", "team", MANAGED],
    ["omega-deploy-billing:1.0", "team", MANAGED],
    // The dependency images omega deploy build makes for this project.
    ["serve-fixture-deps:0123456789abcdef", "", MANAGED],
    // An r<N> tag: that form is reserved for local deployments' revisions.
    ["registry.example.com/team/agent:r5", "", REVISION],
    ["agent:r12", "", REVISION],
    ["team/agent:r0", "team", REVISION]
  ] as const)("refuses --tag %s (prefix %j) before calling docker", async (tag, prefix, message) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", tag, "--project", project, ...(prefix === "" ? [] : ["--prefix", prefix])], c.io)).toBe(1);
    expect(c.out.filter((line) => line.startsWith("Built "))).toEqual([]);
    expect(c.err.join("\n")).toContain(message);
    expect(calls).toEqual([]);
  });

  it.each(["no project files", "a symbolic link", "an invalid --name"])("refuses a project omega deploy refuses (%s), with the same message, before calling docker", async (shape) => {
    let target = project;
    const extra: string[] = [];
    if (shape === "no project files") target = await mkdtemp(path.join(root, "empty-"));
    if (shape === "a symbolic link") await symlink(path.join(project, "omega.studio.json"), path.join(project, "linked.json"));
    if (shape === "an invalid --name") extra.push("--name", "Not_A_Name");
    const local = capture();
    expect(await deployCommand(["--local-docker", "--project", target, ...extra], local.io)).toBe(1);
    const built = capture();
    expect(await deployCommand(["build", "--tag", TAG, "--project", target, ...extra], built.io)).toBe(1);
    expect(local.err.length).toBeGreaterThan(0);
    if (shape === "no project files") {
      const diagnosis = `${target} has no omega.studio.json, and no omega.workflow.json or omega.agent.json from omega init, so it has ` +
        "nothing to deploy. Run `omega init` there, or list its entries in omega.studio.json (run omega dev in it to see what it serves).";
      expect(local.err).toEqual([diagnosis, "Next: run omega deploy frameworks. Configure bridge.command in omega.studio.json per https://docs.futureagi.com/docs/omega/deploy/any-language, or run omega init for a native project."]);
    }
    expect(built.err).toEqual(local.err);
    expect(calls).toEqual([]);
  });

  it("refuses a project whose local deployment has another prefix, with the words --local-docker uses, before calling docker", async () => {
    await writeLocalRecord({ prefix: "team", studio: true });
    const local = capture();
    expect(await deployCommand(["--local-docker", "--project", project], local.io)).toBe(1);
    expect(local.err.join("\n")).toContain("serve-fixture was deployed with prefix team; pass --prefix team.");
    for (const verb of [["build", "--tag", TAG], ["dockerfile", "--stdout"]]) {
      const c = capture();
      expect(await deployCommand([...verb, "--project", project], c.io), verb[0]).toBe(1);
      expect(c.err, verb[0]).toEqual(local.err);
    }
    expect(calls).toEqual([]);
    // With the record's prefix, it builds.
    expect(await deployCommand(["build", "--tag", TAG, "--prefix", "team", "--project", project], capture().io)).toBe(0);
    expect(builds()).toHaveLength(1);
  });

  it("serves the Studio page as the local deployment's record says, and as a first deploy does when there is none", async () => {
    await writeLocalRecord({ prefix: server.DEFAULT_RESOURCE_PREFIX, studio: false });
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], capture().io)).toBe(0);
    const written = capture();
    expect(await deployCommand(["dockerfile", "--stdout", "--project", project], written.io)).toBe(0);
    await rm(path.join(project, ".omega"), { recursive: true, force: true });
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], capture().io)).toBe(0);
    const [recorded, first] = builds().map((build) => build.context!.Dockerfile!.toString("utf8"));
    expect(recorded).not.toContain("\"--studio\"");
    expect(written.out.join("\n")).not.toContain("\"--studio\"");
    expect(first).toContain("\"--studio\"");
  });

  it("takes the project as a path or --project, once, and refuses options it does not take", async () => {
    const cases: Array<readonly [readonly string[], string]> = [
      [["build", "--tag", TAG, project, "--project", project], "Name the project once"],
      [["build", "--tag", TAG, project, root], "omega deploy build does not take"],
      [["build", "--tag", TAG, "--port", "4242", project], "omega deploy build does not take \"--port\""],
      [["build", "--tag", TAG, "--local-docker", project], "omega deploy build does not take \"--local-docker\""],
      [["build", "--tag", TAG, "--control-plane", "https://cp.example", project], "omega deploy build does not take \"--control-plane\""],
      [["build", "--tag", TAG, "--json=yes", project], "--json takes no value"]
    ];
    for (const [args, message] of cases) {
      const c = capture();
      expect(await deployCommand(args, c.io), args.join(" ")).toBe(1);
      expect(c.err.join("\n"), args.join(" ")).toContain(message);
    }
    expect(calls).toEqual([]);
  });

  it("is on the deploy help page, which --help prints without building anything", async () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy build --tag <ref>");
    expect(help).toContain("{tag, imageId, bundleDigest}");
    expect(help).toContain("It starts no container");
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, "--help"], c.io)).toBe(0);
    expect(c.out).toEqual([help]);
    expect(calls).toEqual([]);
  });

  it("is named in the deploy usage line with the other subcommands", () => {
    const usage = deployHelp().split("\n")[0]!;
    const subcommands = /^omega deploy \[([^\]]*)\]/.exec(usage)?.[1]?.split("|") ?? [];
    expect(subcommands).toContain("build");
    expect(subcommands).toContain("dockerfile");
    for (const verb of ["bundle", "status", "teardown", "list", "logs", "revisions", "rollback <revision>", "rotate-token"]) expect(subcommands).toContain(verb);
  });
});

describe("omega deploy build and omega deploy dockerfile", () => {
  it("build builds the Dockerfile and context that dockerfile writes", async () => {
    const out = path.join(root, "context");
    expect(await deployCommand(["dockerfile", "--project", project, "--out", out], capture().io)).toBe(0);
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], capture().io)).toBe(0);
    const context = builds()[0]!.context!;
    for (const file of ["Dockerfile", "project.tar.gz", "omega-sbom.mjs"]) expect(readFileSync(path.join(out, file)), file).toEqual(context[file]);
  });

  it("and the dependency image's, where Docker reports no runtime image ID (both then key it by the runtime's tag)", async () => {
    await withNpmDependencies();
    images.set(server.DEFAULT_RUNTIME_IMAGE, { labels: RUNTIME.labels });
    const out = path.join(root, "context");
    const written = capture();
    expect(await deployCommand(["dockerfile", "--project", project, "--out", out], written.io)).toBe(0);
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], capture().io)).toBe(0);
    const [dependencies, image] = builds();
    for (const file of ["Dockerfile", "stages/node/package.json", "stages/node/package-lock.json"]) {
      expect(readFileSync(path.join(out, "dependencies", file)), file).toEqual(dependencies!.context![file]);
    }
    for (const file of ["Dockerfile", "project.tar.gz", "omega-sbom.mjs"]) expect(readFileSync(path.join(out, file)), file).toEqual(image!.context![file]);
    expect(written.out).toContain(`  Build first     docker build --tag ${tagOf(dependencies!)} ${path.join(out, "dependencies")}`);
  });

  it("and, where Docker reports the runtime's image ID, the same files but for the dependency key, which dockerfile bases on the runtime's tag", async () => {
    await withNpmDependencies();
    const out = path.join(root, "context");
    const written = capture();
    expect(await deployCommand(["dockerfile", "--project", project, "--out", out], written.io)).toBe(0);
    expect(await deployCommand(["build", "--tag", TAG, "--project", project], capture().io)).toBe(0);
    const [dependencies, image] = builds();
    const builtTag = tagOf(dependencies!);
    const writtenDockerfile = readFileSync(path.join(out, "Dockerfile"), "utf8");
    const writtenTag = writtenDockerfile.split("\n").find((line) => line.startsWith("FROM "))!.slice("FROM ".length);
    // Both dependency images are tagged outside every local deployment's repository, where no local deploy's clean-up looks.
    expect(builtTag).toMatch(/^serve-fixture-deps:[0-9a-f]{16}$/);
    expect(writtenTag).toMatch(/^serve-fixture-deps:[0-9a-f]{16}$/);
    expect(writtenTag).not.toBe(builtTag);
    const keyOf = (dockerfile: string) => /^# Key ([0-9a-f]{64}):/mu.exec(dockerfile)![1]!;
    const writtenDependencies = readFileSync(path.join(out, "dependencies", "Dockerfile"), "utf8");
    const builtDependencies = dependencies!.context!.Dockerfile!.toString("utf8");
    expect(writtenDependencies.replaceAll(keyOf(writtenDependencies), keyOf(builtDependencies))).toBe(builtDependencies);
    for (const file of ["stages/node/package.json", "stages/node/package-lock.json"]) {
      expect(readFileSync(path.join(out, "dependencies", file)), file).toEqual(dependencies!.context![file]);
    }
    expect(writtenDockerfile.replace(writtenTag, builtTag)).toBe(image!.context!.Dockerfile!.toString("utf8"));
    for (const file of ["project.tar.gz", "omega-sbom.mjs"]) expect(readFileSync(path.join(out, file)), file).toEqual(image!.context![file]);
    // dockerfile says so when it writes a dependency image.
    expect(written.out.join("\n")).toContain("names the runtime by its tag");
  });
});
