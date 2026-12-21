// The SDK's memory readers on a reused scope id (L08-01 of the 2026-10-22 framework audit).
//
// `ctx.memory.read()` and `harness.defineMemoryView(...)` project the harness's one event log. A scope
// id is caller-authored, so another writer on that log can name the same id with another tenant's
// identity fields. Each case appends such an event and checks the reader does not show it, while the
// reader's own events still show.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { defineHarness } from "./harness-os-sdk.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-sdk-mem-tenancy-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const foreign = { id: "other-tenant-writer", source: "runtime" as const };

describe("SDK memory readers on a reused scope id", () => {
  it("ctx.memory.read() does not show an event that reuses the process scope id with another org", async () => {
    const h = await defineHarness({ name: "mem-tenancy", rootDir: scratchDir(), sandbox: "local" }).start();
    const run = await h
      .defineAgentProcess({
        name: "reader",
        main: (ctx) => {
          ctx.memory.append({ text: "own note" });
          h.os.memory.append({
            kind: "observe",
            scope: h.os.contracts.createMemoryScopeRef({ ...ctx.memory.scope, orgId: "globex" }),
            producer: foreign,
            content: { text: "GLOBEX-SECRET" }
          });
          return ctx.memory.read().map((entry) => entry.text);
        }
      })
      .start();
    expect(run.value).toEqual(["own note"]);
    await h.stop();
  });

  it("defineMemoryView does not show another org's event on a reused id, in either mode", async () => {
    const h = await defineHarness({ name: "mem-tenancy-view", rootDir: scratchDir(), sandbox: "local" }).start();
    const c = h.os.contracts;
    const acme = c.createMemoryScopeRef({ id: "support-scope", scope: "agent", orgId: "acme", agentId: "support" });
    const globex = c.createMemoryScopeRef({ id: "support-scope", scope: "agent", orgId: "globex", agentId: "support" });
    h.os.memory.append({ kind: "observe", scope: acme, producer: foreign, content: { text: "ACME-SECRET" } });
    h.os.memory.append({ kind: "observe", scope: globex, producer: foreign, content: { text: "globex note" } });
    for (const scopeInheritance of ["hierarchy", "exact"] as const) {
      const texts = h.defineMemoryView({ id: `v-${scopeInheritance}`, scope: globex, scopeInheritance }).entries().map((e) => e.text);
      expect(texts).toEqual(["globex note"]);
    }
    await h.stop();
  });
});
