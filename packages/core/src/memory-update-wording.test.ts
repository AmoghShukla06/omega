// the opt-in assembly option `updateWording: "latest-said-at"` adds one sentence to the memory answer
// contract for raw conversation turns: of two differing statements by the user on one subject, the later said-at
// one is current unless the question asks about the past. The validated-fact sentence stays. Default off.
// Synthetic data only.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import type { AgentSpec } from "./types.js";

const FACT_SENTENCE = "A newer write alone does not settle conflicting facts.";
const LATEST = "the one with the later said-at date is the current one";

async function fixture() {
  const memory = new InMemoryMemoryStore({ embedder: null });
  await memory.put({
    scope: "user",
    ownerId: "u1",
    content: "My home city is Lyon.",
    tags: ["conversation"],
    importance: 0.3,
    metadata: { turnRole: "user", source: { timestamp: "2026-01-05T10:00:00.000Z" } },
  });
  await memory.put({
    scope: "user",
    ownerId: "u1",
    content: "My home city is Nantes.",
    tags: ["conversation"],
    importance: 0.3,
    metadata: { turnRole: "user", source: { timestamp: "2026-03-10T10:00:00.000Z" } },
  });
  const assemble = (options: ContextAssemblyOptions) => {
    const agent: AgentSpec = {
      id: "a",
      name: "Recall",
      model: "echo",
      instructions: "Recall facts.",
      memory: { enabled: true, scopes: ["user"] },
    };
    return assembleContextPack({
      agent,
      memory,
      options: { currentDate: "2026-11-30", ...options },
      input: { input: "What is my home city?", userId: "u1" },
      context: { agent, sessionId: "s", runId: "r", traceId: "t" },
    });
  };
  const ids = (await memory.list(undefined, { allTenants: true }))
    .sort((left, right) => left.content.localeCompare(right.content))
    .map((record) => record.id);
  // Record ids and write times differ per run; every other byte is compared.
  const normalise = (text: string) =>
    ids
      .reduce((out, id, index) => out.split(id).join(`id${index}`), text)
      .replace(/"written":"[^"]*"/gu, '"written":"W"');
  return { assemble, normalise };
}

describe("assembly updateWording", () => {
  it("RED-1350-U1: the contract says the later said-at statement is current for raw turns; the validated-fact sentence stays", async () => {
    const { assemble } = await fixture();
    const pack = await assemble({ updateWording: "latest-said-at" } as ContextAssemblyOptions);
    expect(pack.answerPolicy).toContain(LATEST);
    expect(pack.answerPolicy).toContain("unless the question asks about an earlier time");
    expect(pack.answerPolicy).toContain(FACT_SENTENCE);
    const text = renderContextPack(pack);
    expect(text).toContain(LATEST);
    expect(text.indexOf(FACT_SENTENCE)).toBeLessThan(text.indexOf(LATEST));
    expect(pack.totalEstimatedTokens).toBeGreaterThan((await assemble({})).totalEstimatedTokens);
  });

  it("RED-1350-U2: the worded pack is its own context version", async () => {
    const { assemble } = await fixture();
    const on = await assemble({ updateWording: "latest-said-at" } as ContextAssemblyOptions);
    const off = await assemble({});
    expect(on.answerPolicy).toContain(LATEST);
    expect(on.version.fingerprint).not.toBe(off.version.fingerprint);
  });
});

describe("updateWording budget", () => {
  it("the sentence is left out when the token budget has no room for it", async () => {
    const { assemble } = await fixture();
    const bare = await assemble({});
    const tight = await assemble({
      tokenBudget: bare.totalEstimatedTokens,
      updateWording: "latest-said-at",
    } as ContextAssemblyOptions);
    expect(tight.totalEstimatedTokens).toBeLessThanOrEqual(bare.totalEstimatedTokens);
    expect(tight.answerPolicy ?? "").not.toContain(LATEST);
  });
});

describe("guard: updateWording off", () => {
  it("GUARD-1350-OFF-PACK: the pack text is byte-identical to BASE; other values and inherited values change nothing", async () => {
    const { assemble, normalise } = await fixture();
    const off = normalise(renderContextPack(await assemble({})));
    const other = normalise(
      renderContextPack(
        await assemble({ updateWording: "something-else" } as unknown as ContextAssemblyOptions),
      ),
    );
    const inherited = normalise(
      renderContextPack(
        await assemble(
          Object.create({ updateWording: "latest-said-at" }) as ContextAssemblyOptions,
        ),
      ),
    );
    expect(off).toContain(FACT_SENTENCE);
    expect(off).not.toContain(LATEST);
    expect(other).toBe(off);
    expect(inherited).toBe(off);
    // Re-pinned: recordTimes is off by default (no t= rows or t= legend in the pack).
    expect(createHash("sha256").update(off).digest("hex")).toBe(
      "74984cd4ccf81a11be0222e2a9afcdac81eb08043546a7b68b62d1827e43df45",
    );
  });
});
