import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  findForgetTargets,
  forgetUserFactsReport,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  searchProjectMemoryRecords,
  type MemoryProjectScope
} from "./memory-operator.js";

// the operator verbs (/remember, /memory, /recall, /forget in the TUI and line mode, and memory_status)
// keep one user's facts and session records away from another user of the same project.
const dana: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat", userId: "dana" };
const lee: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat", userId: "lee" };
const nobody: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat" };

async function seeded(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  const result = await rememberVerifiedUserFact(store, "The user's dog is named Biscuit.", dana, "slash-remember");
  expect(result.ok).toBe(true);
  // A raw turn of dana's in the same session id, stamped with her owner (runtime automatic write).
  await store.put({ scope: "session", sessionId: "s-1", ownerId: "dana", agentId: "omega-chat", workspaceId: "acme", content: "My cat is Pepper.", tags: ["conversation"], importance: 0.5 });
  return store;
}

describe("slash memory verbs with --user", () => {
  it("/remember with --user dana writes one scope-user record with ownerId dana and workspaceId acme", async () => {
    const store = await seeded();
    const facts = (await store.list()).filter((record) => record.content.includes("Biscuit"));
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ scope: "user", ownerId: "dana", workspaceId: "acme" });
  });

  it("/remember with no user writes scope workspace with no owner (BASE shape)", async () => {
    const store = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(store, "The build uses pnpm.", nobody, "slash-remember");
    const [record] = await store.list();
    expect(record).toMatchObject({ scope: "workspace", workspaceId: "acme" });
    expect(record?.ownerId).toBeUndefined();
  });

  it("/memory lists dana's fact and session turn for dana, none of them for lee or a chat with no user", async () => {
    const store = await seeded();
    const contents = async (ctx: MemoryProjectScope) => (await listProjectMemoryRecords(store, ctx)).map((record) => record.content);
    expect(await contents(dana)).toEqual(expect.arrayContaining(["The user's dog is named Biscuit.", "My cat is Pepper."]));
    expect(await contents(lee)).toEqual([]);
    expect(await contents(nobody)).toEqual([]);
  });

  it("/recall finds dana's fact for dana only", async () => {
    const store = await seeded();
    expect((await searchProjectMemoryRecords(store, "Biscuit", dana)).map((record) => record.content)).toContain("The user's dog is named Biscuit.");
    expect(await searchProjectMemoryRecords(store, "Biscuit", lee)).toEqual([]);
    expect(await searchProjectMemoryRecords(store, "Pepper", lee)).toEqual([]);
  });

  it("/forget by lee erases nothing of dana's; /forget by dana erases her fact", async () => {
    const store = await seeded();
    expect(await findForgetTargets(store, "Biscuit", lee)).toEqual([]);
    const leeReport = await forgetUserFactsReport(store, "Biscuit", lee);
    expect(leeReport.erased).toEqual([]);
    expect((await store.list()).some((record) => record.content.includes("Biscuit"))).toBe(true);
    const danaReport = await forgetUserFactsReport(store, "Biscuit", dana);
    expect(danaReport.erased).toHaveLength(1);
    expect((await store.list()).some((record) => record.content.includes("Biscuit"))).toBe(false);
  });
});
