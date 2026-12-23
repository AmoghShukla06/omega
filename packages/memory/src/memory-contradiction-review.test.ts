import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import {
  buildMemoryContradictionQueue,
  formatContradictionBrief,
  OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL,
  type ContradictionBrief
} from "./memory-contradiction-review.js";
import {
  applyMemoryContradictionResolution,
  memoryRecordsAsOfResolutions,
  resolveMemoryContradiction,
} from "./memory-contradiction-resolve.js";
import { MemoryReviewAuthorityError, verifyMemoryReviewChain } from "./memory-review-authority.js";
import type { MemoryReviewer } from "./memory-review-authority.js";
import type { MemoryRecord } from "./types.js";

const HUMAN: MemoryReviewer = { kind: "human", id: "tomasz@example.com", displayName: "Tomasz", role: "controller" };
const AGENT: MemoryReviewer = { kind: "agent", id: "agent-finance" };

function record(overrides: Partial<MemoryRecord> & { content: string; updatedAt: string }): MemoryRecord {
  return {
    id: overrides.id ?? `mem_${overrides.updatedAt}`,
    scope: overrides.scope ?? "org",
    content: overrides.content,
    tags: overrides.tags ?? [],
    importance: overrides.importance ?? 0.8,
    createdAt: overrides.createdAt ?? overrides.updatedAt,
    updatedAt: overrides.updatedAt,
    ...(overrides.orgId !== undefined ? { orgId: overrides.orgId } : {}),
    ...(overrides.metadata !== undefined ? { metadata: overrides.metadata } : {})
  };
}

const OLDER = record({ id: "mem_old", content: "the vendor payment limit is 100 thousand dollars", updatedAt: "2026-03-01T00:00:00.000Z" });
const NEWER = record({ id: "mem_new", content: "the vendor payment limit is 500 thousand dollars", updatedAt: "2026-07-01T00:00:00.000Z" });

function firstBrief(): ContradictionBrief {
  const briefs = buildMemoryContradictionQueue([OLDER, NEWER]);
  expect(briefs).toHaveLength(1);
  return briefs[0]!;
}

/**
 * Seed the pair into a real store with a guaranteed recording order.
 *
 * `InMemoryMemoryStore` stamps `updatedAt` from the wall clock at millisecond resolution, so two
 * back-to-back puts can TIE and the older/newer assignment then falls to the id tiebreak — which is
 * a random uuid. Two facts learned at different times is the situation being modelled, so the gap
 * is made real rather than asserted around.
 */
async function seedPair(store: InMemoryMemoryStore): Promise<{ readonly brief: ContradictionBrief }> {
  await store.put({ scope: "org", orgId: "acme", content: OLDER.content, tags: [], importance: 0.9 });
  await new Promise((resolve) => setTimeout(resolve, 3));
  await store.put({ scope: "org", orgId: "acme", content: NEWER.content, tags: [], importance: 0.9 });
  const briefs = buildMemoryContradictionQueue(await store.list());
  expect(briefs).toHaveLength(1);
  // The brief must have identified the 100k statement as the older one from the timestamps alone.
  expect(briefs[0]!.older.content).toBe(OLDER.content);
  expect(briefs[0]!.newer.content).toBe(NEWER.content);
  return { brief: briefs[0]! };
}

describe("contradiction review — the brief a person reads", () => {
  it("finds the conflicting pair and states the literal difference", () => {
    const brief = firstBrief();
    expect(brief.protocol).toBe(OMEGA_MEMORY_CONTRADICTION_REVIEW_PROTOCOL);
    expect(brief.older.recordId).toBe("mem_old");
    expect(brief.newer.recordId).toBe("mem_new");
    expect(brief.onlyInOlder).toContain("100");
    expect(brief.onlyInNewer).toContain("500");
    expect(brief.overlap).toBeGreaterThanOrEqual(0.5);
  });

  it("STATES ITS OWN LIMIT: machineCanDecide is false and the question names both readings", () => {
    const brief = firstBrief();
    expect(brief.machineCanDecide).toBe(false);
    expect(brief.question).toContain("CHANGE");
    expect(brief.question).toContain("WRONG");
    expect(brief.options).toContain("newer_supersedes_older");
    expect(brief.options).toContain("older_stands_reject_newer");
    expect(formatContradictionBrief(brief)).toContain("machineCanDecide: false");
  });

  it("carries BOTH provenances so the reviewer knows who told us each side", async () => {
    const inner = new InMemoryMemoryStore();
    const a = createProvenanceStampingMemoryStore(inner, { source: "user", writerAgentId: "cfo-import", now: () => "2026-03-01T00:00:00.000Z" });
    await a.put({ scope: "org", orgId: "acme", content: "the vendor payment limit is 100 thousand dollars", tags: [], importance: 0.9 });
    const b = createProvenanceStampingMemoryStore(inner, { source: "learning", writerAgentId: "agent-scraper", now: () => "2026-07-01T00:00:00.000Z" });
    await b.put({ scope: "org", orgId: "acme", content: "the vendor payment limit is 500 thousand dollars", tags: [], importance: 0.9 });

    const brief = buildMemoryContradictionQueue(await inner.list())[0]!;
    const sides = [brief.older, brief.newer];
    expect(sides.map((side) => side.writeSource).sort()).toEqual(["learning", "user"]);
    expect(sides.every((side) => side.unattributed === false)).toBe(true);
    expect(formatContradictionBrief(brief)).toContain("agent-scraper");
  });

  it("flags an UNATTRIBUTED side, which is itself a reason to distrust it", () => {
    const brief = firstBrief();
    expect(brief.older.unattributed).toBe(true);
    expect(formatContradictionBrief(brief)).toContain("UNATTRIBUTED");
  });

  it("does NOT flag a pure elaboration as a contradiction", () => {
    const base = record({ id: "a", content: "vendor payment limit is 500 thousand dollars", updatedAt: "2026-01-01T00:00:00.000Z" });
    const elaborated = record({ id: "b", content: "vendor payment limit is 500 thousand dollars per quarter", updatedAt: "2026-02-01T00:00:00.000Z" });
    expect(buildMemoryContradictionQueue([base, elaborated])).toHaveLength(0);
  });

  it("does NOT compare across scopes: a workspace fact and an org fact are not in conflict", () => {
    const org = record({ id: "a", scope: "org", content: "the vendor payment limit is 100 thousand dollars", updatedAt: "2026-01-01T00:00:00.000Z" });
    const workspace = record({ id: "b", scope: "workspace", content: "the vendor payment limit is 500 thousand dollars", updatedAt: "2026-02-01T00:00:00.000Z" });
    expect(buildMemoryContradictionQueue([org, workspace])).toHaveLength(0);
  });

  it("uses a declared contentKey as the authoritative subject when both sides carry it", () => {
    const a = record({ id: "a", content: "limit: one hundred k", updatedAt: "2026-01-01T00:00:00.000Z", metadata: { contentKey: "vendor.limit" } });
    const b = record({ id: "b", content: "cap: five hundred k", updatedAt: "2026-02-01T00:00:00.000Z", metadata: { contentKey: "vendor.limit" } });
    // Token overlap alone would MISS this (no shared tokens); the key catches it.
    expect(buildMemoryContradictionQueue([a, b])).toHaveLength(0 + 1);
    expect(buildMemoryContradictionQueue([a, b])[0]!.basis).toBe("content-key");
  });
});

describe("contradiction review — only a person may adjudicate", () => {
  it("REFUSES an agent's resolution", () => {
    expect(() => resolveMemoryContradiction({ brief: firstBrief(), reviewer: AGENT, resolution: "newer_supersedes_older", authenticatedCaller: { id: AGENT.id } })).toThrow(
      MemoryReviewAuthorityError
    );
  });

  it("accepts a person's resolution and receipts it", () => {
    const result = resolveMemoryContradiction({
      brief: firstBrief(),
      reviewer: HUMAN,
      resolution: "newer_supersedes_older",
      validFrom: "2026-06-01T00:00:00.000Z",
      note: "board raised the limit in June",
      now: () => "2026-07-28T00:00:00.000Z"
  , authenticatedCaller: { id: HUMAN.id } });
    expect(result.receipt.decidedBy.id).toBe("tomasz@example.com");
    expect(result.receipt.verdict).toBe("newer_supersedes_older");
    expect((result.receipt.detail as Record<string, unknown>).validFrom).toBe("2026-06-01T00:00:00.000Z");
    expect(verifyMemoryReviewChain([result.receipt]).ok).toBe(true);
  });
});

describe("contradiction review — bi-temporal, append-only application", () => {
  it("writes a typed link carrying validFrom/invalidAt and DELETES NOTHING", async () => {
    const store = new InMemoryMemoryStore();
    const { brief } = await seedPair(store);
    const before = (await store.list()).map((item) => item.id).sort();

    const result = resolveMemoryContradiction({
      brief,
      reviewer: HUMAN,
      resolution: "newer_supersedes_older",
      validFrom: "2026-06-01T00:00:00.000Z"
  , authenticatedCaller: { id: HUMAN.id } });
    const applied = await applyMemoryContradictionResolution(store, result);
    expect(applied.applied).toHaveLength(1);
    expect(applied.unapplied).toHaveLength(0);

    // BOTH records still exist. Nothing was destroyed to resolve the conflict.
    expect((await store.list()).map((item) => item.id).sort()).toEqual(before);

    const links = await store.listLinks();
    expect(links).toHaveLength(1);
    expect(links[0]!.kind).toBe("updates");
    expect(links[0]!.metadata!.validFrom).toBe("2026-06-01T00:00:00.000Z");
    expect(links[0]!.metadata!.invalidAt).toBe("2026-06-01T00:00:00.000Z");
    expect(links[0]!.metadata!.receiptHash).toBe(result.receipt.entryHash);
  });

  it("answers 'what did we believe in April' — the question no competitor answers", async () => {
    const store = new InMemoryMemoryStore();
    const { brief } = await seedPair(store);
    const result = resolveMemoryContradiction({ brief, reviewer: HUMAN, resolution: "newer_supersedes_older", validFrom: "2026-06-01T00:00:00.000Z", authenticatedCaller: { id: HUMAN.id } });
    await applyMemoryContradictionResolution(store, result);

    const records = await store.list();
    const links = await store.listLinks();

    // In April the store believed the 100k limit — and can still say so, months after it changed.
    const april = memoryRecordsAsOfResolutions(records, links, "2026-04-15T00:00:00.000Z");
    expect(april.map((item) => item.content)).toEqual([OLDER.content]);

    const july = memoryRecordsAsOfResolutions(records, links, "2026-07-15T00:00:00.000Z");
    expect(july.map((item) => item.content)).toEqual([NEWER.content]);
  });

  it("a rejected statement is invalidated, not deleted, so the mistake stays auditable", async () => {
    const store = new InMemoryMemoryStore();
    const { brief } = await seedPair(store);
    const result = resolveMemoryContradiction({ brief, reviewer: HUMAN, resolution: "older_stands_reject_newer", authenticatedCaller: { id: HUMAN.id } });
    await applyMemoryContradictionResolution(store, result);

    expect(await store.list()).toHaveLength(2);
    const links = await store.listLinks();
    expect(links[0]!.kind).toBe("contradicts");
    const now = memoryRecordsAsOfResolutions(await store.list(), links, new Date(Date.now() + 60_000).toISOString());
    expect(now.map((item) => item.content)).toEqual([OLDER.content]);
  });

  it("'both valid in different contexts' invalidates NEITHER", async () => {
    const store = new InMemoryMemoryStore();
    const { brief } = await seedPair(store);
    const result = resolveMemoryContradiction({ brief, reviewer: HUMAN, resolution: "both_valid_different_context", authenticatedCaller: { id: HUMAN.id } });
    await applyMemoryContradictionResolution(store, result);
    const asOf = memoryRecordsAsOfResolutions(await store.list(), await store.listLinks(), "2026-12-01T00:00:00.000Z");
    expect(asOf).toHaveLength(2);
  });

  it("escalation records the conflict visibly and invalidates nothing", async () => {
    const store = new InMemoryMemoryStore();
    const { brief } = await seedPair(store);
    const result = resolveMemoryContradiction({ brief, reviewer: HUMAN, resolution: "escalate", authenticatedCaller: { id: HUMAN.id } });
    await applyMemoryContradictionResolution(store, result);
    const links = await store.listLinks();
    expect(links[0]!.metadata!.escalated).toBe(true);
    expect(memoryRecordsAsOfResolutions(await store.list(), links, "2026-12-01T00:00:00.000Z")).toHaveLength(2);
  });

  it("a resolved pair is not re-queued for review", async () => {
    const briefs = buildMemoryContradictionQueue([
      { ...OLDER, metadata: { supersededBy: "mem_new" } },
      NEWER
    ]);
    expect(briefs).toHaveLength(0);
  });

  it("tells the truth when the store cannot hold the resolution links", async () => {
    const store: import("./stores/memory.js").MemoryStore = {
      put: async () => OLDER,
      search: async () => [],
      list: async () => [],
      delete: async () => false
    };
    const result = resolveMemoryContradiction({ brief: firstBrief(), reviewer: HUMAN, resolution: "newer_supersedes_older", authenticatedCaller: { id: HUMAN.id } });
    const applied = await applyMemoryContradictionResolution(store, result);
    expect(applied.applied).toHaveLength(0);
    expect(applied.unapplied).toHaveLength(1);
    expect(applied.reason).toContain("MemoryConnector");
  });
});
