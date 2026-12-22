// `omega deploy dockerfile` (no Docker at all). It writes the Dockerfile `omega deploy build` builds for the
// project, with the files that Dockerfile needs beside it, into .omega/deploy/dockerfile/<name> or --out, and
// prints where and how to build it; it keeps any file already there unless --force; it refuses an --out inside
// the project (but under its .omega/), where the next bundle would take the written files in; --stdout prints the
// Dockerfile alone and writes nothing; and it refuses what `omega deploy` refuses, with the same words.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

let root: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deploy-dockerfile-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
});

afterEach(async () => {
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function withNpmDependencies(): Promise<void> {
  await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
}

describe("omega deploy dockerfile", () => {
  it("writes the Dockerfile and its build context under .omega/deploy/dockerfile/<name> by default, and prints where", async () => {
    const c = capture();
    expect(await deployCommand(["dockerfile", "--project", project], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    const out = path.join(project, ".omega", "deploy", "dockerfile", "serve-fixture");
    expect((await readdir(out)).sort()).toEqual(["Dockerfile", "omega-sbom.mjs", "project.tar.gz"]);
    const dockerfile = await readFile(path.join(out, "Dockerfile"), "utf8");
    expect(dockerfile.split("\n")[1]).toBe(`FROM ${server.DEFAULT_RUNTIME_IMAGE}`);
    expect(dockerfile).toContain(`ADD project.tar.gz ${server.PROJECT_DIR_IN_IMAGE}/`);
    expect(dockerfile).toContain("ENV OMEGA_DEPLOY_NAME=serve-fixture OMEGA_DEPLOY_REVISION=1");
    expect(dockerfile).toContain("\"--studio\"");
    expect(await readFile(path.join(out, "omega-sbom.mjs"), "utf8")).toBe(server.SBOM_COLLECTOR);
    const digest = createHash("sha256").update(await readFile(path.join(out, "project.tar.gz"))).digest("hex");
    expect(dockerfile).toContain(`${server.LABELS.bundle}="${digest}"`);
    // The labels omega deploy build stamps: built from the deployment, never the ones teardown --local-docker selects by.
    const labels = dockerfile.split("\n").filter((line) => line.startsWith("LABEL ")).join("\n");
    expect(labels).toContain("org.omega.deploy.built-from=\"serve-fixture\"");
    for (const key of [server.LABELS.managed, server.LABELS.prefix, server.LABELS.name]) expect(labels).not.toContain(`${key}=`);
    // The bundle is the one omega deploy bundle writes for the same project.
    const bundled = capture();
    expect(await deployCommand(["bundle", "--project", project, "--out", path.join(root, "b.tar.gz"), "--json"], bundled.io)).toBe(0);
    expect(digest).toBe((JSON.parse(bundled.out.join("\n")) as { sha256: string }).sha256);
    expect(c.out[0]).toBe(`Wrote ${path.join(out, "Dockerfile")} for serve-fixture`);
    expect(c.out).toContain(`  Build it with   docker build --tag <ref> ${out}`);
    expect(c.out.join("\n")).toContain(`  Runtime         ${server.DEFAULT_RUNTIME_IMAGE} must be on the Docker host that builds it`);
    // Only dockerfile and --compose read OMEGA_RUNTIME_IMAGE; the build paths build the default runtime image.
    expect(c.out.join("\n")).toContain("omega deploy build and omega deploy --local-docker build the default runtime image there when it is missing and do not read OMEGA_RUNTIME_IMAGE");
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it("builds FROM the runtime OMEGA_RUNTIME_IMAGE names when --runtime-image is not given, and local names the local tag", async () => {
    const named = "registry.example.com/team/runtime:2";
    const c = capture();
    expect(await deployCommand(["dockerfile", project, "--stdout"], { ...c.io, env: { OMEGA_RUNTIME_IMAGE: named } })).toBe(0);
    expect(c.out.join("\n").split("\n")).toContain(`FROM ${named}`);
    const flagged = capture();
    expect(await deployCommand(["dockerfile", project, "--stdout", "--runtime-image", "acme/runtime:1"], { ...flagged.io, env: { OMEGA_RUNTIME_IMAGE: named } })).toBe(0);
    expect(flagged.out.join("\n").split("\n")).toContain("FROM acme/runtime:1");
    const local = capture();
    expect(await deployCommand(["dockerfile", project, "--stdout"], { ...local.io, env: { OMEGA_RUNTIME_IMAGE: "local" } })).toBe(0);
    expect(local.out.join("\n").split("\n")).toContain(`FROM ${server.DEFAULT_RUNTIME_IMAGE}`);
    // A checkout is not a released package: with nothing named, the export keeps the local tag.
    const plain = capture();
    expect(await deployCommand(["dockerfile", project, "--stdout"], plain.io)).toBe(0);
    expect(plain.out.join("\n").split("\n")).toContain(`FROM ${server.DEFAULT_RUNTIME_IMAGE}`);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it("--out <dir> writes there, and keeps every existing file unless --force", async () => {
    const out = path.join(root, "image");
    expect(await deployCommand(["dockerfile", project, "--out", out], capture().io)).toBe(0);
    const generated = await readFile(path.join(out, "Dockerfile"), "utf8");
    await writeFile(path.join(out, "Dockerfile"), "# mine\n");
    await rm(path.join(out, "project.tar.gz"));
    const kept = capture();
    expect(await deployCommand(["dockerfile", project, "--out", out], kept.io)).toBe(1);
    expect(kept.out).toEqual([]);
    expect(kept.err.join("\n")).toContain(path.join(out, "Dockerfile"));
    expect(kept.err.join("\n")).toContain("--force");
    expect(await readFile(path.join(out, "Dockerfile"), "utf8")).toBe("# mine\n");
    // Nothing is written while anything is in the way, not even the files that are not.
    expect(existsSync(path.join(out, "project.tar.gz"))).toBe(false);
    const forced = capture();
    expect(await deployCommand(["dockerfile", project, "--out", out, "--force"], forced.io)).toBe(0);
    expect(await readFile(path.join(out, "Dockerfile"), "utf8")).toBe(generated);
    expect(existsSync(path.join(out, "project.tar.gz"))).toBe(true);
  });

  it("--stdout prints the Dockerfile alone and writes nothing; the files it needs are named on stderr", async () => {
    const c = capture();
    expect(await deployCommand(["dockerfile", "--stdout", "--project", project], c.io)).toBe(0);
    expect(existsSync(path.join(project, ".omega", "deploy", "dockerfile"))).toBe(false);
    const out = path.join(root, "image");
    expect(await deployCommand(["dockerfile", "--project", project, "--out", out], capture().io)).toBe(0);
    expect(`${c.out.join("\n")}\n`).toBe(await readFile(path.join(out, "Dockerfile"), "utf8"));
    expect(c.err).toHaveLength(1);
    expect(c.err[0]).toContain("project.tar.gz");
    expect(c.err[0]).toContain("omega-sbom.mjs");
    expect(c.err[0]).toContain("--out <dir>");
  });

  it("--no-studio and --runtime-image change the Dockerfile as they change a local deploy's image", async () => {
    const c = capture();
    expect(await deployCommand(["dockerfile", "--stdout", "--no-studio", "--runtime-image", "registry.example.com/team/omega-runtime:1", project], c.io)).toBe(0);
    const text = c.out.join("\n");
    expect(text.split("\n")[1]).toBe("FROM registry.example.com/team/omega-runtime:1");
    expect(text).not.toContain("\"--studio\"");
  });

  it("writes the dependency image's Dockerfile and stage files under dependencies/ when the project installs anything", async () => {
    await withNpmDependencies();
    const out = path.join(root, "image");
    const c = capture();
    expect(await deployCommand(["dockerfile", project, "--out", out], c.io)).toBe(0);
    const dependencies = await readFile(path.join(out, "dependencies", "Dockerfile"), "utf8");
    expect(dependencies).toContain(`FROM ${server.DEFAULT_RUNTIME_IMAGE} AS base`);
    expect(dependencies).toContain("org.omega.deploy.built-from=\"serve-fixture\"");
    for (const key of [server.LABELS.managed, server.LABELS.prefix, server.LABELS.name]) expect(dependencies).not.toContain(`${key}=`);
    expect(existsSync(path.join(out, "dependencies", "stages", "node", "package.json"))).toBe(true);
    expect(existsSync(path.join(out, "dependencies", "stages", "node", "package-lock.json"))).toBe(true);
    const from = (await readFile(path.join(out, "Dockerfile"), "utf8")).split("\n")[1]!;
    // Tagged outside every local deployment's repository, so no local deploy's clean-up removes it.
    expect(from).toMatch(/^FROM serve-fixture-deps:[0-9a-f]{16}$/);
    expect(c.out).toContain(`  Build first     docker build --tag ${from.replace("FROM ", "")} ${path.join(out, "dependencies")}`);
  });

  it("refuses an --out inside the project, whose next bundle would take the written files in, unless it is under the project's .omega/", async () => {
    const fallback = path.join(project, ".omega", "deploy", "dockerfile", "serve-fixture");
    await symlink(project, path.join(root, "alias"));
    for (const out of [project, path.join(project, "sub"), path.join(root, "alias", "sub")]) {
      const c = capture();
      expect(await deployCommand(["dockerfile", "--project", project, "--out", out], c.io), out).toBe(1);
      expect(c.out, out).toEqual([]);
      expect(c.err.join("\n"), out).toContain("Choose another --out");
      expect(c.err.join("\n"), out).toContain(fallback);
    }
    expect(existsSync(path.join(project, "Dockerfile"))).toBe(false);
    expect(existsSync(path.join(project, "project.tar.gz"))).toBe(false);
    expect(existsSync(path.join(project, "sub"))).toBe(false);
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
    // Under the project's .omega/, which no bundle takes in, it writes.
    const local = path.join(project, ".omega", "image");
    expect(await deployCommand(["dockerfile", "--project", project, "--out", local], capture().io)).toBe(0);
    expect(existsSync(path.join(local, "Dockerfile"))).toBe(true);
  });

  it("refuses --stdout with --out or --force, an --out that is a file, and options it does not take", async () => {
    const file = path.join(root, "a-file");
    await writeFile(file, "x");
    const cases: Array<readonly [readonly string[], string]> = [
      [["dockerfile", "--stdout", "--out", path.join(root, "image"), project], "Choose --out <dir> or --stdout, not both."],
      [["dockerfile", "--stdout", "--force", project], "--force is for --out"],
      [["dockerfile", "--out", file, project], "is a file"],
      [["dockerfile", "--out", path.join(root, "image"), "--out", path.join(root, "other"), project], "--out is given more than once"],
      [["dockerfile", "--tag", "agent:1", project], "omega deploy dockerfile does not take \"--tag\""],
      [["dockerfile", "--json", project], "omega deploy dockerfile does not take \"--json\""],
      [["dockerfile", "--local-docker", project], "omega deploy dockerfile does not take \"--local-docker\""]
    ];
    for (const [args, message] of cases) {
      const c = capture();
      expect(await deployCommand(args, c.io), args.join(" ")).toBe(1);
      expect(c.out, args.join(" ")).toEqual([]);
      expect(c.err.join("\n"), args.join(" ")).toContain(message);
    }
    expect(await readFile(file, "utf8")).toBe("x");
    expect(existsSync(path.join(root, "image"))).toBe(false);
  });

  it.each(["no project files", "a symbolic link", "an invalid --name"])("refuses a project omega deploy refuses (%s), with the same message, writing nothing", async (shape) => {
    let target = project;
    const extra: string[] = [];
    if (shape === "no project files") target = await mkdtemp(path.join(root, "empty-"));
    if (shape === "a symbolic link") await symlink(path.join(project, "omega.studio.json"), path.join(project, "linked.json"));
    if (shape === "an invalid --name") extra.push("--name", "Not_A_Name");
    const local = capture();
    expect(await deployCommand(["--local-docker", "--project", target, ...extra], local.io)).toBe(1);
    const written = capture();
    expect(await deployCommand(["dockerfile", "--project", target, ...extra], written.io)).toBe(1);
    expect(local.err.length).toBeGreaterThan(0);
    if (shape === "no project files") {
      const diagnosis = `${target} has no omega.studio.json, and no omega.workflow.json or omega.agent.json from omega init, so it has ` +
        "nothing to deploy. Run `omega init` there, or list its entries in omega.studio.json (run omega dev in it to see what it serves).";
      expect(local.err).toEqual([diagnosis, "Next: run omega deploy frameworks. Configure bridge.command in omega.studio.json per https://docs.futureagi.com/docs/omega/deploy/any-language, or run omega init for a native project."]);
    }
    expect(written.err).toEqual(local.err);
    expect(written.out).toEqual([]);
    expect(existsSync(path.join(target, ".omega", "deploy", "dockerfile"))).toBe(false);
  });

  it("is on the deploy help page", () => {
    const help = deployHelp();
    expect(help).toContain("omega deploy dockerfile [--out <dir>] [--stdout] [--force]");
    expect(help).toContain(".omega/deploy/dockerfile/<name>");
  });
});
