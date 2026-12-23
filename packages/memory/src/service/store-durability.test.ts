import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// Every fsync the store issues, by the path of the descriptor it was opened on.
const synced = vi.hoisted(() => ({ paths: [] as string[], opened: new Map<number, string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      synced.opened.set(fd, storePathOf(args[0]));
      return fd;
    },
    fsyncSync: (fd: number) => {
      // Resolved now: a closed descriptor's number is reused by the next open.
      synced.paths.push(synced.opened.get(fd) ?? "");
      return actual.fsyncSync(fd);
    }
  };
});

const { createMemoryEventLog } = await import("../event-log/index.js");
const { createManagedMemoryService } = await import("./service.js");
const { createMemoryScopeTree } = await import("./scope-tree.js");

const ADMIN = "memory-admin";

function open(root: string) {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(root, "memory.jsonl") }),
    tree: createMemoryScopeTree(),
    rootDir: root,
    superAdminIds: [ADMIN]
  });
}

const syncedPaths = () => synced.paths;

afterEach(() => {
  synced.paths.length = 0;
  synced.opened.clear();
});

describe("managed memory store durability", () => {
  it("fsyncs the tree and grant logs before an admin operation returns", () => {
    const root = mkdtempSync(join(tmpdir(), "omega-memory-store-fsync-"));
    const service = open(root);
    const dir = join(root, "memory-service");

    service.addNode(ADMIN, { path: "org:acme" });
    expect(syncedPaths()).toContain(join(dir, "tree.jsonl"));

    synced.paths.length = 0;
    service.grant(ADMIN, "org:acme", "writer", ["read", "write"]);
    expect(syncedPaths()).toContain(join(dir, "grants.jsonl"));

    synced.paths.length = 0;
    service.revoke(ADMIN, "org:acme", "writer", ["write"]);
    expect(syncedPaths()).toContain(join(dir, "grants.jsonl"));

    // Appends, in order, and a fresh service rebuilds the same ACL from them.
    const ops = readFileSync(join(dir, "grants.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).op);
    expect(ops).toEqual(["grant", "revoke"]);
    const reopened = open(root);
    expect(reopened.evaluateAccess("writer", "org:acme", "read").allowed).toBe(true);
    expect(reopened.evaluateAccess("writer", "org:acme", "write").allowed).toBe(false);
  });
});
