import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { workspaceSearchTool } from "./agent-runtime.js";
import {
  buildWorkspaceMap,
  flushWorkspaceInventories,
  formatWorkspaceMap,
  searchWorkspaceInventory,
} from "./context-files.js";

function fixture(): { readonly root: string; readonly sandbox: LocalSandbox } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-workspace-index-"));
  mkdirSync(path.join(root, "src"), { recursive: true });
  mkdirSync(path.join(root, "node_modules", "ignored"), { recursive: true });
  writeFileSync(path.join(root, "src", "keep.ts"), "export function keep() {}\n");
  writeFileSync(path.join(root, "src", "remove.ts"), "export function remove() {}\n");
  writeFileSync(path.join(root, "node_modules", "ignored", "package.js"), "ignored()\n");
  return { root, sandbox: new LocalSandbox(root) };
}

describe("persistent workspace inventory", () => {
  it("shows a cold warming map, persists metadata, and updates changed and removed paths", async () => {
    const { root, sandbox } = fixture();
    try {
      const cold = await buildWorkspaceMap(sandbox, undefined, { waitForInventory: false });
      expect(cold.inventory?.status).toBe("warming");

      const ready = await buildWorkspaceMap(sandbox);
      expect(ready.inventory).toMatchObject({ status: "ready", source: "persistent" });
      expect(ready.entries).toContain("src/keep.ts");
      expect(ready.entries).not.toContain("node_modules/ignored/package.js");
      expect(readFileSync(path.join(root, ".omega", "workspace-index.json"), "utf8")).toContain(
        "omega-workspace-inventory/v1",
      );

      writeFileSync(path.join(root, "src", "keep.ts"), "export function changed() {}\n");
      rmSync(path.join(root, "src", "remove.ts"));
      const nextSandbox = new LocalSandbox(root);
      const warm = await buildWorkspaceMap(nextSandbox, undefined, { waitForInventory: false });
      expect(warm.inventory?.source).toBe("persistent");
      expect(warm.entries).toContain("src/remove.ts");
      const next = await buildWorkspaceMap(nextSandbox);
      expect(next.entries).toContain("src/keep.ts");
      expect(next.entries).not.toContain("src/remove.ts");
      expect(next.symbols.map((symbol) => symbol.name)).toContain("changed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rescans only changed files after loading a persisted inventory", async () => {
    const { root, sandbox } = fixture();
    try {
      await buildWorkspaceMap(sandbox);
      writeFileSync(path.join(root, "src", "keep.ts"), "export function changedAgain() {}\n");
      const changedSandbox = new LocalSandbox(root);
      const changedReads: string[] = [];
      const changedReadBytes = changedSandbox.readFileBytes.bind(changedSandbox);
      changedSandbox.readFileBytes = async (filePath, maxBytes) => {
        changedReads.push(filePath);
        return changedReadBytes(filePath, maxBytes);
      };
      await buildWorkspaceMap(changedSandbox);
      expect(changedReads.filter((filePath) => !filePath.startsWith(".omega/")).sort()).toEqual([
        "src/keep.ts",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports bounded read-only workspace_search over the same inventory", async () => {
    const { root, sandbox } = fixture();
    try {
      await buildWorkspaceMap(sandbox);
      const result = await searchWorkspaceInventory(sandbox, "keep");
      expect(result.matches.map((entry) => entry.path)).toEqual(["src/keep.ts"]);
      expect(result.inventory.source).toBe("persistent");

      const toolResult = await workspaceSearchTool().execute({ query: "src", maxHits: 1 }, {
        sandbox,
      } as never);
      expect(toolResult).toMatchObject({ total: 3, truncated: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels a running scan without writing a partial inventory and retries", async () => {
    const { root, sandbox } = fixture();
    try {
      const originalList = sandbox.listEntriesBounded.bind(sandbox);
      sandbox.listEntriesBounded = async (dirPath, options) => {
        await new Promise((wait) => setTimeout(wait, 100));
        return originalList(dirPath, options);
      };
      const warming = await buildWorkspaceMap(sandbox, undefined, { waitForInventory: false });
      expect(warming.inventory?.status).toBe("warming");
      await flushWorkspaceInventories(sandbox, { timeoutMs: 0 });
      expect(() =>
        readFileSync(path.join(root, ".omega", "workspace-index.json"), "utf8"),
      ).toThrow();
      await new Promise((wait) => setTimeout(wait, 120));
      const repaired = await buildWorkspaceMap(sandbox, undefined, { refresh: true });
      expect(repaired.entries).toContain("src/keep.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prunes deletions and continues after a depth-limited directory", async () => {
    const { root, sandbox } = fixture();
    try {
      mkdirSync(path.join(root, "a", "b", "c", "d", "e1", "deeper"), { recursive: true });
      mkdirSync(path.join(root, "a", "b", "c", "d", "e2"), { recursive: true });
      writeFileSync(path.join(root, "a", "b", "c", "d", "e1", "deeper", "hidden.ts"), "hidden()\n");
      writeFileSync(
        path.join(root, "a", "b", "c", "d", "e2", "late.ts"),
        "export const late = true;\n",
      );
      await buildWorkspaceMap(sandbox);
      rmSync(path.join(root, "src", "remove.ts"));

      const next = await buildWorkspaceMap(new LocalSandbox(root));
      expect(next.entries).not.toContain("src/remove.ts");
      expect(next.entries).toContain("a/b/c/d/e2/late.ts");
      expect(next.inventory).toMatchObject({
        removedPaths: 1,
        truncated: false,
        depthLimited: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops invalid persisted timestamps before map and tool output", async () => {
    for (const indexedAt of ["\u001b]0;pwn\u0007", "x".repeat(1_000_000)]) {
      const { root, sandbox } = fixture();
      try {
        mkdirSync(path.join(root, ".omega"), { recursive: true });
        writeFileSync(
          path.join(root, ".omega", "workspace-index.json"),
          JSON.stringify({
            protocol: "omega-workspace-inventory/v1",
            indexedAt,
            entries: [],
            truncated: false,
            scan: {
              scannedEntries: 0,
              changedPaths: 0,
              removedPaths: 0,
              ignoredPaths: 0,
              truncated: false,
            },
          }),
          "utf8",
        );
        const map = await buildWorkspaceMap(sandbox, undefined, { waitForInventory: false });
        expect(map.inventory?.indexedAt).toBeUndefined();
        expect(formatWorkspaceMap(map, false)).not.toContain("\u001b");
        const search = await searchWorkspaceInventory(sandbox, "src");
        expect(JSON.stringify(search)).not.toContain(indexedAt);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("reports an in-memory inventory when a refresh cannot persist", async () => {
    const { root, sandbox } = fixture();
    try {
      await buildWorkspaceMap(sandbox);
      sandbox.writeFile = async () => {
        throw new Error("read-only");
      };
      sandbox.describeConfinement = (() => ({ root: "" })) as never;
      writeFileSync(path.join(root, "src", "keep.ts"), "export function changedAfterLoad() {}\n");
      const refreshed = await buildWorkspaceMap(sandbox, undefined, { refresh: true });
      expect(refreshed.inventory?.source).toBe("memory");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not read or overwrite a symlinked persisted index", async () => {
    const { root, sandbox } = fixture();
    const victim = path.join(root, "outside.txt");
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(victim, "keep me\n", "utf8");
      symlinkSync(victim, path.join(root, ".omega", "workspace-index.json"));
      const map = await buildWorkspaceMap(sandbox);
      expect(map.entries).toContain("src/keep.ts");
      expect(readFileSync(victim, "utf8")).toBe("keep me\n");
      expect(lstatSync(path.join(root, ".omega", "workspace-index.json")).isSymbolicLink()).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains persistent lexical impact sources for queried maps", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-workspace-impact-index-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "definition.ts"), "export function alpha() {}\n", "utf8");
    writeFileSync(path.join(root, "src", "caller.ts"), "alpha();\n", "utf8");
    const sandbox = new LocalSandbox(root);
    try {
      await buildWorkspaceMap(sandbox);
      const map = await buildWorkspaceMap(sandbox, "alpha");
      expect(map.impact?.incoming.map((reference) => reference.path)).toEqual(["src/caller.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not expose symbols from ignored persisted entries", async () => {
    const { root, sandbox } = fixture();
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(
        path.join(root, ".omega", "workspace-index.json"),
        JSON.stringify({
          protocol: "omega-workspace-inventory/v1",
          indexedAt: new Date().toISOString(),
          entries: [
            {
              path: ".private.ts",
              kind: "file",
              ignored: true,
              symbols: [
                {
                  path: ".private.ts",
                  language: "typescript",
                  kind: "function",
                  name: "privateSymbol",
                  line: 1,
                  signature: "function privateSymbol() {}",
                },
              ],
            },
          ],
          truncated: false,
          scan: {
            scannedEntries: 1,
            changedPaths: 0,
            removedPaths: 0,
            ignoredPaths: 1,
            truncated: false,
          },
        }),
        "utf8",
      );
      const map = await buildWorkspaceMap(sandbox, "private", { waitForInventory: false });
      expect(map.symbols.map((symbol) => symbol.name)).not.toContain("privateSymbol");
      await buildWorkspaceMap(sandbox);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an entry with more symbols than the persisted bound", async () => {
    const { root, sandbox } = fixture();
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      const symbols = Array.from({ length: 1_201 }, (_, index) => ({
        path: "src/keep.ts",
        language: "typescript",
        kind: "function",
        name: `poisoned${index}`,
        line: index + 1,
        signature: "function poisoned() {}",
      }));
      writeFileSync(
        path.join(root, ".omega", "workspace-index.json"),
        JSON.stringify({
          protocol: "omega-workspace-inventory/v1",
          indexedAt: new Date().toISOString(),
          entries: [{ path: "src/keep.ts", kind: "file", ignored: false, symbols }],
          truncated: false,
          scan: {
            scannedEntries: 1,
            changedPaths: 0,
            removedPaths: 0,
            ignoredPaths: 0,
            truncated: false,
          },
        }),
        "utf8",
      );
      const map = await buildWorkspaceMap(sandbox, undefined, { waitForInventory: false });
      expect(map.symbols.map((symbol) => symbol.name)).not.toContain("poisoned0");
      await buildWorkspaceMap(sandbox);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not trust persisted ignore decisions for unsafe paths", async () => {
    const { root, sandbox } = fixture();
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(
        path.join(root, ".omega", "workspace-index.json"),
        JSON.stringify({
          protocol: "omega-workspace-inventory/v1",
          indexedAt: new Date().toISOString(),
          entries: [
            {
              path: ".private.ts",
              kind: "file",
              ignored: false,
              symbols: [
                {
                  path: ".private.ts",
                  language: "typescript",
                  kind: "function",
                  name: "privateSymbol",
                  line: 1,
                  signature: "function privateSymbol() {}",
                },
              ],
            },
          ],
          truncated: false,
          scan: {
            scannedEntries: 1,
            changedPaths: 0,
            removedPaths: 0,
            ignoredPaths: 0,
            truncated: false,
          },
        }),
        "utf8",
      );
      const map = await buildWorkspaceMap(sandbox, "private", { waitForInventory: false });
      expect(map.entries).not.toContain(".private.ts");
      expect(map.symbols.map((symbol) => symbol.name)).not.toContain("privateSymbol");
      const search = await searchWorkspaceInventory(sandbox, "private");
      expect(search.matches).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not use an unbounded text read for a known large file", async () => {
    const largeFileReads: string[] = [];
    const sandbox = {
      listEntriesBounded: async () => ({
        entries: [
          {
            name: "large.ts",
            kind: "file",
            size: 2 * 1024 * 1024 + 1,
            modifiedAt: new Date().toISOString(),
          },
        ],
        complete: true,
        truncated: false,
        enumeratedEntries: 1,
      }),
      readFile: async (filePath: string) => {
        if (filePath === "large.ts") largeFileReads.push(filePath);
        throw new Error("read unavailable");
      },
      writeFile: async () => {
        throw new Error("read-only");
      },
    } as unknown as LocalSandbox;
    const map = await buildWorkspaceMap(sandbox);
    expect(map.entries).toContain("large.ts");
    expect(largeFileReads).toEqual([]);
    expect(map.omitted).toContainEqual(expect.objectContaining({ kind: "large-file" }));
    expect(map.inventory?.source).toBe("memory");
  });

  it("retains prior paths when a directory listing is truncated", async () => {
    const { root, sandbox } = fixture();
    try {
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(
        path.join(root, ".omega", "workspace-index.json"),
        JSON.stringify({
          protocol: "omega-workspace-inventory/v1",
          indexedAt: new Date().toISOString(),
          entries: [
            {
              path: "src/previous.ts",
              kind: "file",
              ignored: false,
              size: 1,
              modifiedAt: new Date().toISOString(),
              hash: "sha256:" + "0".repeat(64),
            },
          ],
          truncated: false,
          scan: {
            scannedEntries: 1,
            changedPaths: 0,
            removedPaths: 0,
            ignoredPaths: 0,
            truncated: false,
          },
        }),
        "utf8",
      );
      const originalList = sandbox.listEntriesBounded.bind(sandbox);
      sandbox.listEntriesBounded = async (dirPath, options) => {
        if (dirPath === ".") {
          return {
            entries: [{ name: "src", kind: "directory" }],
            complete: false,
            truncated: true,
            enumeratedEntries: 1,
            stopReason: "deadline",
          };
        }
        return originalList(dirPath, options);
      };
      const map = await buildWorkspaceMap(sandbox);
      expect(map.entries).toContain("src/previous.ts");
      expect(map.inventory?.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
