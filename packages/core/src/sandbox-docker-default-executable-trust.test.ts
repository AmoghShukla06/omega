/**
 * The default Docker executable lookup trusts no `docker` or `podman` a sandboxed command could have written: PATH entries that are
 * relative (they name the working directory) and candidates inside the sandbox root, as written or through a link, are
 * skipped. Each test plants a script that only exits; none is run.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox } from "./sandbox.js";

const REFUSAL = "Unable to resolve a trusted Docker or Podman executable from PATH.";
const RUNTIMES = ["docker", "podman"] as const;
const previousPath = process.env["PATH"];
const outers: string[] = [];

afterEach(async () => {
  if (previousPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = previousPath;
  await Promise.all(outers.splice(0).map((outer) => rm(outer, { recursive: true, force: true })));
});

async function layout(runtime: (typeof RUNTIMES)[number] = "docker"): Promise<{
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
    await writeFile(path.join(dir, runtime), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(dir, runtime), 0o755);
  }
  return { outer, root, planted, trustedBin };
}

function selectedExecutable(sandbox: DockerSandbox): string {
  return (sandbox as unknown as { readonly dockerExecutable: { readonly path: string } })
    .dockerExecutable.path;
}

describe.skipIf(process.platform === "win32")("default Docker executable lookup", () => {
  it.each(RUNTIMES)(
    "skips a %s inside the sandbox root (node_modules/.bin first on PATH)",
    async (runtime) => {
      const { root, planted } = await layout(runtime);
      process.env["PATH"] = planted;
      expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
        REFUSAL,
      );
    },
  );

  it.each(RUNTIMES)(
    "takes the first %s outside the root when a workspace directory comes first",
    async (runtime) => {
      const { root, planted, trustedBin } = await layout(runtime);
      process.env["PATH"] = [planted, trustedBin].join(path.delimiter);
      expect(
        selectedExecutable(new DockerSandbox({ mode: "docker", image: "unused:test", root })),
      ).toBe(path.join(trustedBin, runtime));
    },
  );

  it.each(RUNTIMES)(
    "skips a relative PATH entry (%s), which names the working directory",
    async (runtime) => {
      const { root, trustedBin } = await layout(runtime);
      process.env["PATH"] = path.relative(process.cwd(), trustedBin);
      expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
        REFUSAL,
      );
    },
  );

  it.each(RUNTIMES)(
    "skips a %s outside the root that links to a file inside it",
    async (runtime) => {
      const { outer, root, planted } = await layout(runtime);
      const linkBin = path.join(outer, "link-bin");
      await mkdir(linkBin);
      await symlink(path.join(planted, runtime), path.join(linkBin, runtime));
      process.env["PATH"] = linkBin;
      expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root })).toThrow(
        REFUSAL,
      );
    },
  );
});
