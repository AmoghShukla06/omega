import { InMemoryMemoryStore, type MemorySearchResult, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";

/**
 * chat's `/memory search` names the ranking in user terms instead of the raw strategy label
 * (`law      : focused (auto)`); `--json` keeps the strategy fields. Synthetic records only.
 */

const PROJECT_ID = "project-alpha";

/** A store whose results carry a retrieval explanation, as a strategy-aware store stamps them. */
class ExplainedStore extends InMemoryMemoryStore {
  constructor(private readonly law: NonNullable<MemorySearchResult["strategy"]>) {
    super();
  }

  override async search(query: Parameters<MemoryStore["search"]>[0]): Promise<MemorySearchResult[]> {
    return (await super.search(query)).map((result) => ({ ...result, strategy: this.law }));
  }
}

async function searchOutput(law: NonNullable<MemorySearchResult["strategy"]>, json = false): Promise<string> {
  const memory = new ExplainedStore(law);
  await memory.put({ scope: "workspace", workspaceId: PROJECT_ID, agentId: "agent-chat", content: "prefer command palette JSON receipts", tags: ["convention"], importance: 0.7 });
  const buffer: string[] = [];
  const registry = new ChatSlashRegistry<void>().register(
    createMemoryTransparencySlashCommand<void>({
      memory,
      projectId: PROJECT_ID,
      sessionId: "session-1",
      agentId: "agent-chat",
      json,
      io: { stdout: { write: (value: string) => buffer.push(value) > 0 }, env: {} }
    })
  );
  await registry.dispatch(`/memory search command palette${json ? " --json" : ""}`, undefined);
  return buffer.join("");
}

describe("/memory search names its ranking in user terms", () => {
  it("an automatic ranking with no cue reads as a question shape", async () => {
    const text = await searchOutput({ strategy: "focused", selection: "auto", why: "no shape cue", matched: [] });

    expect(text).toContain("ranked as a single-answer question (picked from the query's wording)");
    expect(text).not.toContain("law      :");
    expect(text).not.toContain("(auto)");
    expect(text).not.toContain("default composed law");
  });

  it("an automatic ranking names the words that picked it, without the strategy prefix", async () => {
    const text = await searchOutput({ strategy: "temporal", selection: "auto", why: "time cue", matched: ["temporal:how long ago"] });

    expect(text).toContain("ranked as a question about when (picked from the query's wording: how long ago)");
    expect(text).not.toContain("temporal");
  });

  it("--json keeps the strategy fields", async () => {
    const text = await searchOutput({ strategy: "focused", selection: "auto", why: "no shape cue", matched: [] }, true);

    expect(text).toContain("\"selection\":\"auto\"");
    expect(text).toContain("\"name\":\"focused\"");
  });
});
