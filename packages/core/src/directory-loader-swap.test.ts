/**
 * A folder load reads only what it planned: a subfolder swapped for a link out of the folder after the
 * walk, before or while a file loads, is not loaded from.
 */
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDirectory } from "./directory-loader.js";

// The built-in loaders, wrapped so a test can flip a folder while one of them reads `secret.txt`.
const flipAround = vi.hoisted(() => ({
  during: undefined as (() => Promise<() => Promise<void>>) | undefined,
}));
vi.mock("./document-loaders.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./document-loaders.js")>();
  return {
    ...original,
    loadDocuments: async (...args: Parameters<typeof original.loadDocuments>) => {
      const flip =
        typeof args[0] === "string" && args[0].endsWith("secret.txt")
          ? flipAround.during
          : undefined;
      const restore = await flip?.();
      try {
        return await original.loadDocuments(...args);
      } finally {
        await restore?.();
      }
    },
  };
});

const MARK = "OUTSIDE-MARK";
let base: string;
let root: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dirload-swap-")));
  root = path.join(base, "root");
  await mkdir(path.join(root, "sub"), { recursive: true });
  await mkdir(path.join(base, "outside"));
  await writeFile(path.join(base, "outside", "secret.txt"), MARK);
  await writeFile(path.join(root, "a.txt"), "a");
  await writeFile(path.join(root, "sub", "secret.txt"), "inside");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function swapSub(): Promise<void> {
  await rm(path.join(root, "sub"), { recursive: true, force: true });
  await symlink(path.join(base, "outside"), path.join(root, "sub"));
}

const text = async (file: string) => [{ pageContent: await readFile(file, "utf8"), metadata: {} }];

describe("loadDirectory and a folder swapped after planning", () => {
  it("does not load a file whose folder was swapped before it loads", async () => {
    let first = true;
    const result = await loadDirectory(root, {
      concurrency: 1,
      loaders: {
        ".txt": async (file) => {
          if (first) {
            first = false;
            await swapSub();
          }
          return text(file);
        },
      },
    });
    expect(result.documents.map((document) => document.pageContent)).not.toContain(MARK);
    expect(result.skipped).toContainEqual({ path: "sub/secret.txt", reason: "load_failed" });
  });

  it("drops a file whose folder was swapped while it loaded", async () => {
    const result = await loadDirectory(root, {
      concurrency: 1,
      loaders: {
        ".txt": async (file) => {
          if (file.endsWith(`${path.sep}secret.txt`)) await swapSub();
          return text(file);
        },
      },
    });
    expect(result.documents.map((document) => document.pageContent)).not.toContain(MARK);
  });

  // Only Linux reaches the held-open folder by path (through /proc); elsewhere the built-in loaders read by path.
  it.skipIf(process.platform !== "linux")(
    "never loads through a folder flipped to a link and back around a built-in load",
    async () => {
      const held = path.join(base, "held");
      flipAround.during = async () => {
        await rename(path.join(root, "sub"), held);
        await symlink(path.join(base, "outside"), path.join(root, "sub"));
        return async () => {
          await rm(path.join(root, "sub"));
          await rename(held, path.join(root, "sub"));
        };
      };
      try {
        const result = await loadDirectory(root, { concurrency: 1 });
        const contents = result.documents.map((document) => document.pageContent);
        expect(contents).not.toContain(MARK);
        expect(contents).toContain("inside");
        expect(result.documents.map((document) => document.metadata["source"])).toContain(
          path.join(root, "sub", "secret.txt"),
        );
      } finally {
        flipAround.during = undefined;
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "never loads through a folder flipped to a link and back while the built-in loaders read",
    async () => {
      await symlink(path.join(base, "outside"), path.join(base, "link"));
      // Another process flips `sub` between the real folder and a link out of the root, as fast as it can.
      const flips = [
        [path.join(root, "sub"), path.join(base, "held")],
        [path.join(base, "link"), path.join(root, "sub")],
        [path.join(root, "sub"), path.join(base, "link")],
        [path.join(base, "held"), path.join(root, "sub")],
      ];
      const flipper = spawn(
        process.execPath,
        [
          "-e",
          `const { renameSync } = require("node:fs"); const flips = ${JSON.stringify(flips)};
           for (;;) for (const [from, to] of flips) renameSync(from, to);`,
        ],
        { stdio: "ignore" },
      );
      const seen: string[] = [];
      try {
        const until = Date.now() + 2_000;
        while (Date.now() < until) {
          const result = await loadDirectory(root, { concurrency: 1 }).catch(() => undefined);
          for (const document of result?.documents ?? []) seen.push(document.pageContent);
        }
      } finally {
        flipper.kill("SIGKILL");
        await new Promise((resolve) => flipper.once("exit", resolve));
      }
      expect(seen).toContain("a");
      expect(seen).not.toContain(MARK);
    },
  );
});
