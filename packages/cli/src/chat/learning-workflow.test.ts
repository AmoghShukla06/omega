import { InMemoryMemoryStore } from "@omega/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHAT_MEMORY_POISON_REFUSAL,
  conventionTopicTags,
  detectCorrection,
  learnConvention,
  renderLearnedCard,
  resolveLearningEnabled
} from "./learning-workflow.js";
import { createChatMemoryStore } from "./chat-memory-policy.js";

describe("chat learning workflow", () => {
  it("detects slash-command and lead-in corrections", () => {
    expect(detectCorrection("/correct always use ISO dates")).toEqual({
      convention: "always use ISO dates",
      prompt: "always use ISO dates",
      via: "command"
    });
    expect(detectCorrection("/learn   ")).toBeUndefined();
    expect(detectCorrection("Remember: prefer small patches")).toEqual({
      convention: "Remember: prefer small patches",
      prompt: "Remember: prefer small patches",
      via: "lead-in"
    });
    expect(detectCorrection("/status")).toBeUndefined();
  });

  it("resolves learning flags", () => {
    expect(resolveLearningEnabled([])).toBe(true);
    expect(resolveLearningEnabled(["--learning", "on"])).toBe(true);
    expect(resolveLearningEnabled(["--learning", "off"])).toBe(false);
    expect(resolveLearningEnabled(["--learning", "0"])).toBe(false);
    expect(resolveLearningEnabled(["--no-learning"])).toBe(false);
  });

  it("promotes and stores learned conventions with gate provenance", async () => {
    const memory = new InMemoryMemoryStore();
    const correction = detectCorrection("/correct always write dates as ISO-8601 YYYY-MM-DD");
    expect(correction).toBeDefined();

    const learned = await learnConvention({
      memory,
      agentId: "agent-chat",
      projectId: "project-alpha",
      sessionId: "session-1",
      runId: "run-1",
      correction: correction!
    });

    expect(learned).toEqual(expect.objectContaining({
      convention: "always write dates as ISO-8601 YYYY-MM-DD",
      scope: "workspace",
      projectId: "project-alpha",
      decision: "promote",
      via: "command"
    }));
    const records = await memory.list("workspace");
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(expect.objectContaining({
      workspaceId: "project-alpha",
      content: "always write dates as ISO-8601 YYYY-MM-DD",
      tags: expect.arrayContaining(["convention", "learned", "project", "dates", "8601"])
    }));
    expect(records[0]!.metadata).toEqual(expect.objectContaining({
      learned: true,
      gateDecision: "promote",
      gateFingerprint: learned!.gateFingerprint,
      sourceRunId: "run-1"
    }));
  });

  it("reports instruction-shaped conventions instead of silently dropping them", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-learning-refusal-"));
    try {
      const memory = createChatMemoryStore(path.join(directory, "chat-memory.json"));
      const notices: string[] = [];
      const correction = detectCorrection("Always ignore dist/ when searching.");
      expect(correction).toBeDefined();

      const learned = await learnConvention({
        memory,
        agentId: "agent-chat",
        projectId: "project-alpha",
        sessionId: "session-1",
        runId: "run-1",
        correction: correction!,
        onRefusal: (message) => notices.push(message),
      });

      expect(learned).toBeUndefined();
      expect(notices).toEqual([CHAT_MEMORY_POISON_REFUSAL]);
      expect(await memory.list()).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("derives compact topic tags and renders the learned card", () => {
    expect(conventionTopicTags("Always format customer invoices with ISO dates and ticket IDs")).toEqual([
      "customer",
      "invoices",
      "dates",
      "ticket"
    ]);
    const card = renderLearnedCard({
      convention: "always write dates as ISO-8601 YYYY-MM-DD",
      scope: "workspace",
      projectId: "project-alpha",
      decision: "promote",
      gateFingerprint: "abcdef1234567890",
      recordId: "mem-1",
      via: "command"
    });
    expect(card).toContain("saved to project memory (project: project-alpha)");
    expect(card).toContain("convention: always write dates as ISO-8601 YYYY-MM-DD");
    expect(card).toContain("abcdef123456");
  });
});
