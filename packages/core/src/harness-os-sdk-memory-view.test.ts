// Omega Agent Harness OS - SDK defineMemoryView tests (Phase 8A.5, read-only projection).
//
// Proves the memory view is a thin, deterministic bind over `createMemoryTranslator`: same log =>
// identical view; `hierarchy` inherits ancestor scopes while a sibling stays invisible; `exact` sees
// only declared ids; an unverified claim is hidden by default (fail-closed, governance invariant §4.1)
// and only appears (labeled) under the explicit `includeUnverified` escape hatch; and the sugar equals
// the escape hatch (view.read() deep-equals a hand-built translator over the same log). Nothing writes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness, HarnessSdkError, isHarnessSdkError } from "./harness-os-sdk.js";
import { createMemoryTranslator } from "./harness-os-memory-event-log.js";
import type { HarnessHandle } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-memview-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** Seed one org-level observe, one process-level observe, one sibling-process observe, one process claim. */
function seedMemory(h: HarnessHandle): {
  orgScope: ReturnType<HarnessHandle["os"]["contracts"]["createMemoryScopeRef"]>;
  procScope: ReturnType<HarnessHandle["os"]["contracts"]["createMemoryScopeRef"]>;
} {
  const c = h.os.contracts;
  const orgScope = c.createMemoryScopeRef({ id: "org:acme", scope: "org", orgId: "acme" });
  const procScope = c.createMemoryScopeRef({ id: "process:p1", scope: "process", orgId: "acme", processId: "p1" });
  const siblingScope = c.createMemoryScopeRef({ id: "process:p2", scope: "process", orgId: "acme", processId: "p2" });
  const producer = { id: "tester", source: "runtime" as const };
  h.os.memory.append({ kind: "observe", scope: orgScope, producer, content: { text: "org-note" } });
  h.os.memory.append({ kind: "observe", scope: procScope, producer, content: { text: "proc-note" } });
  h.os.memory.append({ kind: "observe", scope: siblingScope, producer, content: { text: "sibling-note" } });
  h.os.memory.append({ kind: "claim", scope: procScope, producer, content: { text: "proc-claim" } });
  return { orgScope, procScope };
}

describe("defineMemoryView - read-only deterministic projection", () => {
  it("hierarchy inherits an ancestor scope but not a sibling, and hides an unverified claim by default", async () => {
    const h = await defineHarness({ name: "memview", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    const view = h.defineMemoryView({ id: "v", scope: procScope });
    const texts = view.entries().map((e) => e.text);
    expect(texts).toContain("org-note"); // ancestor (org contains process by orgId)
    expect(texts).toContain("proc-note"); // own scope
    expect(texts).not.toContain("sibling-note"); // sibling process scope is not contained
    expect(texts).not.toContain("proc-claim"); // unverified claim hidden (fail-closed)
    expect(view.version).toBe("1");
    await h.stop();
  });

  it("exact mode sees only the declared scope id (no ancestor inheritance)", async () => {
    const h = await defineHarness({ name: "memview-exact", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    const view = h.defineMemoryView({ id: "v-exact", scope: procScope, scopeInheritance: "exact" });
    const texts = view.entries().map((e) => e.text);
    expect(texts).toEqual(["proc-note"]); // not org-note (different id), not the unverified claim
    await h.stop();
  });

  it("includeUnverified surfaces the claim, labeled unverified", async () => {
    const h = await defineHarness({ name: "memview-unv", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    const view = h.defineMemoryView({ id: "v-unv", scope: procScope, includeUnverified: true });
    const claim = view.entries().find((e) => e.text === "proc-claim");
    expect(claim).toBeDefined();
    expect(claim?.labels).toContain("unverified");
    await h.stop();
  });

  it("is deterministic (same log => identical view) and equals the raw translator (escape hatch parity)", async () => {
    const h = await defineHarness({ name: "memview-det", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    const view = h.defineMemoryView({ id: "v", scope: procScope });
    // Deterministic: two reads over the same log are identical.
    expect(view.read()).toEqual(view.read());
    // Escape-hatch parity: the sugar equals a hand-built translator with the same resolved config.
    const raw = createMemoryTranslator({
      id: "v",
      version: "1",
      scope: procScope,
      scopeInheritance: "hierarchy",
      includeUnverified: false
    }).translate(h.os.memory);
    expect(view.read()).toEqual(raw);
    await h.stop();
  });

  it("rejects a malformed config with a typed invalid_config", async () => {
    const h = await defineHarness({ name: "memview-bad", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    expect(() => h.defineMemoryView({ id: "", scope: procScope })).toThrow(HarnessSdkError);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      h.defineMemoryView({ id: "x", scope: {} as any });
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "invalid_config")).toBe(true);
    }
    await h.stop();
  });

  it("a view read after stop() fails closed (stopped)", async () => {
    const h = await defineHarness({ name: "memview-stop", rootDir: scratchDir(), sandbox: "local" }).start();
    const { procScope } = seedMemory(h);
    const view = h.defineMemoryView({ id: "v", scope: procScope });
    await h.stop();
    expect(() => view.read()).toThrow(HarnessSdkError);
    try {
      view.entries();
      throw new Error("should have thrown");
    } catch (error) {
      expect(isHarnessSdkError(error, "stopped")).toBe(true);
    }
  });
});
