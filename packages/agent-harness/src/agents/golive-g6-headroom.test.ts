import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ORGANIZED_COMPACTION_SUMMARY_HEADER, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { sessionPaths } from "./session-store.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const isSummary = (request: ModelRequest) => request.metadata?.purpose === "omega-agents-compaction";
const compaction = { atMessages: 6, keepRecentMessages: 2 };
type StoredMessage = { role: string; content: string; pinned?: boolean };
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-g6-headroom-")));
  dirs.push(root); return root;
}
async function history(root: string, sessionId: string): Promise<StoredMessage[]> {
  return JSON.parse(await readFile(sessionPaths(root, sessionId).state, "utf8")).history;
}

describe("G6 AS-14 stored-message headroom", () => {
  it("continues six short exchanges across reopen at cap eight without losing committed history", async () => {
    const root = await workspace(); const sessionId = "shrinking";
    const provider = functionModel({ respond: (request) => {
      if (isSummary(request)) {
        const prompt = String(request.messages.at(-1)?.content);
        const older = prompt.split("OLDER TURNS (replaced by your summary):\n")[1] ?? "";
        // Preserve every previously committed question identifier, not a fixture-only unseen fact.
        return [...new Set(older.match(/Q\d+/g) ?? [])].join(",") || ".";
      }
      const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
      const question = String(lastUser?.content).match(/^Q\d+/)?.[0];
      return `answer ${question} committed.`;
    } });
    let before: StoredMessage[] = [];
    let adopted = 0;
    for (let i = 0; i < 6; i++) {
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, memory: false,
        maxSessionMessages: 8, context: { compaction } });
      const start = provider.calls;
      try {
        if (i === 3) {
          const older = before.slice(0, -2);
          expect(older.map((m) => `[${m.role}] ${m.content}`).join("\n").length).toBeLessThan(256);
          const summary = `${ORGANIZED_COMPACTION_SUMMARY_HEADER}\n\nQ0,Q1\n\n[Current todos] none`;
          expect(summary.length).toBeLessThan(older.reduce((sum, m) => sum + m.content.length, 0));
        }
        const pending = handle.run({ task: `Q${i}: keep the blue receipt until the final check.`, sessionId });
        await expect(pending, `short continuation ${i + 1}`).resolves.toMatchObject({ status: "completed" });
        const result = await pending;
        const after = await history(root, sessionId);
        expect(after.length).toBeLessThanOrEqual(8);
        expect(after.slice(-2)).toEqual([{ role: "user", content: `Q${i}: keep the blue receipt until the final check.` }, { role: "assistant", content: `answer Q${i} committed.` }]);
        expect(result.session).toMatchObject({ durable: true, execution: "idle", messages: after.length });
        const helpers = provider.requests.slice(start).filter(isSummary);
        expect(helpers.length).toBeLessThanOrEqual(1);
        expect(result.context?.summarizerCalls).toBe(helpers.length);
        if (result.context?.compactions) {
          adopted += result.context.compactions;
          expect(helpers).toHaveLength(1);
          const older = String(helpers[0]!.messages.at(-1)?.content);
          for (const message of before.slice(0, -2)) expect(older).toContain(message.content);
          expect(after.slice(1, -2)).toEqual(before.slice(-2));
          expect(after[0]?.pinned).toBe(true);
          for (let prior = 0; prior < i - 1; prior++) expect(after[0]?.content).toContain(`Q${prior}`);
        } else {
          expect(helpers).toHaveLength(0);
          expect(after.slice(0, -2)).toEqual(before);
        }
        before = after;
      } finally { await handle.close(); }
    }
    expect(adopted).toBeGreaterThan(0);
    expect(provider.requests.filter((request) => !isSummary(request))).toHaveLength(6);
    for (let i = 0; i < 6; i++) expect(JSON.stringify(before)).toContain(`Q${i}`);
  });

  it.each(["empty", "nonshrinking"] as const)("bounds %s helpers under message pressure and retains history across explicit retries", async (mode) => {
    const root = await workspace(); const sessionId = "doomed";
    const provider = functionModel({ respond: (request) => isSummary(request)
      ? mode === "empty" ? "" : "z".repeat(6000)
      : "answer is committed." });
    const open = (maxModelCalls = 14) => createOmegaAgent({ provider, workspaceRoot: root, memory: false,
      maxSessionMessages: 8, maxModelCalls, context: { compaction } });
    const seed = await open();
    try {
      for (let i = 0; i < 3; i++) expect((await seed.run({ task: `Q${i}`, sessionId })).status).toBe("completed");
    } finally { await seed.close(); }
    const before = await history(root, sessionId);
    expect(before).toHaveLength(6);
    for (const maxModelCalls of [14, 14, 2]) {
      const handle = await open(maxModelCalls); const start = provider.calls;
      try {
        const result = await handle.run({ task: "next", sessionId });
        expect(result.status).toBe("failed");
        const attempts = maxModelCalls === 2 ? 1 : 2;
        expect(result.context).toMatchObject({ compactions: 0, summarizerCalls: attempts,
          refusal: { reason: maxModelCalls === 2 ? "summary_unavailable" : "consecutive_failures", summaryCalls: attempts } });
        expect(provider.requests.slice(start)).toHaveLength(attempts);
        expect(provider.requests.slice(start).every(isSummary)).toBe(true);
        expect(await history(root, sessionId)).toEqual(before);
        expect(result.session).toMatchObject({ durable: true, execution: "idle", messages: 6 });
      } finally { await handle.close(); }
    }
  });

  it("still refuses full stored-message and oversized-input byte caps before provider dispatch", async () => {
    const root = await workspace(); const sessionId = "full";
    const provider = functionModel({ respond: () => "answer is committed." });
    const seed = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, maxSessionMessages: 8 });
    try {
      for (let i = 0; i < 4; i++) expect((await seed.run({ task: `Q${i}`, sessionId })).status).toBe("completed");
    } finally { await seed.close(); }
    const before = await readFile(sessionPaths(root, sessionId).state, "utf8");
    const calls = provider.calls;
    const full = await createOmegaAgent({ provider, workspaceRoot: root, memory: false, maxSessionMessages: 8 });
    try { await expect(full.run({ task: "next", sessionId })).rejects.toMatchObject({ code: "limit" }); }
    finally { await full.close(); }
    expect(provider.calls).toBe(calls);
    expect(await readFile(sessionPaths(root, sessionId).state, "utf8")).toBe(before);
    const bytes = await createOmegaAgent({ provider, workspaceRoot: root, memory: false,
      maxSessionMessages: 8, maxSessionBytes: 4096, context: { compaction } });
    try { await expect(bytes.run({ task: "x".repeat(6000), sessionId: "bytes" })).rejects.toMatchObject({ code: "limit" }); }
    finally { await bytes.close(); }
    expect(provider.calls).toBe(calls);
  });
});
