import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileSubagentSessionStore } from "./subagents.js";

describe("FileSubagentSessionStore lock", () => {
  it("takes over a dead owner's lock at once", async () => {
    await withStoreLock(async ({ store, lockPath }) => {
      await writeFile(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: 2147483647 }),
        "utf8",
      );
      const startedAt = Date.now();
      expect(await store.list()).toEqual([]);
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    });
  });

  it.each([
    ["no owner.json", undefined],
    ["a half-written owner.json", '{"pid":'],
  ])(
    "takes over a fresh lock with %s, but not at once",
    async (_name, ownerText) => {
      await withStoreLock(async ({ store, lockPath }) => {
        if (ownerText !== undefined) {
          await writeFile(path.join(lockPath, "owner.json"), ownerText, "utf8");
        }
        let done = false;
        const pending = store.list().finally(() => {
          done = true;
        });
        await delay(1_000);
        expect(done, "its maker may still be about to sign it").toBe(false);
        expect(await pending).toEqual([]);
      });
    },
    15_000,
  );

  it("respects a living owner's signed lock past the unsigned limit", async () => {
    await withStoreLock(async ({ store, lockPath }) => {
      const owner = JSON.stringify({ pid: process.pid });
      await writeFile(path.join(lockPath, "owner.json"), owner, "utf8");
      const old = new Date(Date.now() - 10_000);
      await utimes(lockPath, old, old);
      await expect(store.list()).rejects.toThrow("Timed out acquiring subagent session store lock");
      expect(await readFile(path.join(lockPath, "owner.json"), "utf8")).toBe(owner);
    });
  }, 15_000);

  it("lets only one of several waiters take over an unsigned lock", async () => {
    await withStoreLock(async ({ storePath, lockPath }) => {
      const old = new Date(Date.now() - 3_000);
      await utimes(lockPath, old, old);
      // Straight to the file lock: the queue in front of it would serialize callers of one process.
      type Locked = { withFileLock(operation: () => Promise<void>): Promise<void> };
      let inside = 0;
      let most = 0;
      await Promise.all(
        Array.from({ length: 4 }, () =>
          (new FileSubagentSessionStore(storePath) as unknown as Locked).withFileLock(async () => {
            inside += 1;
            most = Math.max(most, inside);
            await delay(50);
            inside -= 1;
          }),
        ),
      );
      expect(most).toBe(1);
    });
  }, 15_000);

  it("does not let a slow maker sign a lock that was taken over", async () => {
    await withStoreLock(async ({ store, lockPath }) => {
      const signer = store as unknown as { signFileLock(token: string): Promise<boolean> };
      expect(await signer.signFileLock("taker")).toBe(true);
      expect(await signer.signFileLock("slow maker")).toBe(false);
      expect(JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8")).token).toBe(
        "taker",
      );
    });
  });
});

/** Runs `check` on a store whose lock folder another process has just made and not signed. */
async function withStoreLock(
  check: (locked: {
    readonly store: FileSubagentSessionStore;
    readonly storePath: string;
    readonly lockPath: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-lock-"));
  const storePath = path.join(root, "subagent-sessions.json");
  const lockPath = `${path.resolve(storePath)}.lock`;
  try {
    await mkdir(lockPath);
    await check({ store: new FileSubagentSessionStore(storePath), storePath, lockPath });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
