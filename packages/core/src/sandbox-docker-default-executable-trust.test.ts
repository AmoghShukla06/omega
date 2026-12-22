/**
 * The default Docker executable lookup trusts no `docker` a sandboxed command could have written: PATH entries that are
 * relative (they name the working directory) and candidates inside the sandbox root, as written or through a link, are
 * skipped. Each test plants a script that only exits; none is run.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./sandbox.js";

const REFUSAL = "Unable to resolve a trusted default Docker executable from PATH.";
const previousPath = process.env["PATH"];
const outers: string[] = [];

afterEach(async () => {
  if (previousPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = previousPath;
  await Promise.all(outers.splice(0).map((outer) => rm(outer, { recursive: true, force: true })));
});

async function layout(): Promise<{
  readonly outer: string;
  readonly root: string;
  readonly planted: string;
  readonly trustedBin: string;
}> {
  const outer = await mkdtemp(path.join(tmpdir(), "omega-docker-path-trust-"));
  outers.push(outer);
  const root = path.join(outer, "workspace");
  const planted = path.join(root, "node_modules", ".bin");
  const trustedBin = path.join(outer, "bin");
  await mkdir(planted, { recursive: true });
  await mkdir(trustedBin);
  for (const dir of [planted, trustedBin]) {
    await writeFile(path.join(dir, "docker"), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(dir, "docker"), 0o755);
  }
  return { outer, root, planted, trustedBin };
}

function selectedExecutable(sandbox: DockerSandbox): string {
  return (sandbox as unknown as { readonly dockerExecutable: { readonly path: string } })
    .dockerExecutable.path;
}

describe.skipIf(process.platform === "win32")("default Docker executable lookup", () => {
  it("skips a docker inside the sandbox root (node_modules/.bin first on PATH)", async () => {
    const { root, planted } = await layout();
    process.env["PATH"] = planted;
    expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
      REFUSAL,
    );
  });

  it("takes the first docker outside the root when a workspace directory comes first", async () => {
    const { root, planted, trustedBin } = await layout();
    process.env["PATH"] = [planted, trustedBin].join(path.delimiter);
    expect(
      selectedExecutable(new DockerSandbox({ mode: "docker", image: "unused:test", root })),
    ).toBe(path.join(trustedBin, "docker"));
  });

  it("skips a relative PATH entry, which names the working directory", async () => {
    const { root, trustedBin } = await layout();
    process.env["PATH"] = path.relative(process.cwd(), trustedBin);
    expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
      REFUSAL,
    );
  });

  it("skips a docker outside the root that links to a file inside it", async () => {
    const { outer, root, planted } = await layout();
    const linkBin = path.join(outer, "link-bin");
    await mkdir(linkBin);
    await symlink(path.join(planted, "docker"), path.join(linkBin, "docker"));
    process.env["PATH"] = linkBin;
    expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
      REFUSAL,
    );
  });
});
