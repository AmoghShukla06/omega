/**
 * Artifact collection and the verification copy read what they checked. A directory swapped for a link
 * out of the workspace after the matches were confined, or a file swapped for a FIFO after its lstat,
 * must fail the operation: nothing outside the workspace is collected and nothing blocks.
 */
import { execFileSync } from "node:child_process";
import { constants, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider } from "../../harness-os-sandbox.js";
import {
  collectWorkspaceArtifacts,
  copyHostWorkspaceForVerification,
} from "../sandbox-docker/workspace-fs.js";

const MARK = "OUTSIDE-MARK";
let base: string;
let outside: string;
let artifactRoot: string;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-collect-swap-")));
  outside = path.join(base, "outside");
  artifactRoot = path.join(base, "artifacts");
  await mkdir(path.join(outside, "sub"), { recursive: true });
  await writeFile(path.join(outside, "sub", "f.txt"), MARK);
  await mkdir(artifactRoot);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** An artifact store that swaps `<root>/sub` for a link out of the workspace while the first file is stored. */
function swappingStore(root: string): { store: ArtifactFS; stored: string[] } {
  const inner = createArtifactFs({ root: artifactRoot });
  const stored: string[] = [];
  let swapped = false;
  const store = new Proxy(inner, {
    get(target, key, receiver) {
      if (key !== "put") return Reflect.get(target, key, receiver) as unknown;
      return async (bytes: Uint8Array, meta: Parameters<ArtifactFS["put"]>[1]) => {
        stored.push(Buffer.from(bytes).toString("utf8"));
        if (!swapped) {
          swapped = true;
          await rm(path.join(root, "sub"), { recursive: true, force: true });
          await symlink(path.join(outside, "sub"), path.join(root, "sub"));
        }
        return target.put(bytes, meta);
      };
    },
  });
  return { store, stored };
}

async function seed(root: string): Promise<void> {
  await mkdir(path.join(root, "sub"), { recursive: true });
  await writeFile(path.join(root, "a.txt"), "a");
  await writeFile(path.join(root, "sub", "f.txt"), "inside");
}

describe("artifact collection does not follow a directory swapped after matching", () => {
  it("container provider, host side", async () => {
    const root = path.join(base, "ws");
    await seed(root);
    const { store, stored } = swappingStore(root);
    await collectWorkspaceArtifacts(
      { id: "ws", rootDir: root, providerId: "container", createdAt: new Date().toISOString() },
      ["a.txt", "sub/f.txt"],
      store,
    ).catch(() => undefined);
    expect(stored).not.toContain(MARK);
  });

  it("local provider", async () => {
    const provider = createLocalSandboxProvider({ baseDir: path.join(base, "local") });
    const workspace = await provider.createWorkspace({
      files: { "a.txt": "a", "sub/f.txt": "inside" },
    });
    try {
      const { store, stored } = swappingStore(workspace.rootDir);
      await provider
        .collectArtifacts(workspace, ["a.txt", "sub/f.txt"], store)
        .catch(() => undefined);
      expect(stored).not.toContain(MARK);
    } finally {
      await rm(path.join(workspace.rootDir, "sub"), { force: true });
      await provider.destroyWorkspace(workspace);
    }
  });
});

describe("the verification copy does not block on a FIFO swapped in after the lstat", () => {
  it.skipIf(process.platform !== "linux")("fails the copy instead", async () => {
    const sourceRoot = path.join(base, "source");
    const targetRoot = path.join(base, "target");
    await mkdir(sourceRoot);
    await mkdir(targetRoot);
    await writeFile(path.join(sourceRoot, "f"), "data");
    const identity = (dir: string) => {
      const info = lstatSync(dir, { bigint: true });
      return { device: info.dev.toString(), inode: info.ino.toString() };
    };
    const workspace = (id: string, rootDir: string) => ({
      id,
      rootDir,
      providerId: "container",
      createdAt: new Date().toISOString(),
    });
    const fifo = path.join(sourceRoot, "f");
    const copy = copyHostWorkspaceForVerification(
      workspace("source", sourceRoot),
      workspace("target", targetRoot),
      {},
      {
        sourceIdentity: identity(sourceRoot),
        targetIdentity: identity(targetRoot),
        beforeOpenEntry: async (relativePath) => {
          if (relativePath !== "f") return;
          await rm(fifo);
          execFileSync("mkfifo", [fifo]);
        },
      },
    );
    const outcome = await Promise.race([
      copy.then(
        () => "copied",
        () => "refused",
      ),
      new Promise<string>((resolve) => setTimeout(resolve, 3_000, "blocked")),
    ]);
    // Release a blocked open so its worker thread can finish either way.
    if (outcome === "blocked")
      await (await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK)).close();
    expect(outcome).toBe("refused");
    await expect(readFile(path.join(targetRoot, "f"))).rejects.toThrow();
  });
});
