import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OMEGA_BUILDER_TEMPLATES, createAgentBuilderPlanFromBrief, type AgentBuilderBriefCategory } from "./builder.js";
import { createOmegaAppFromBrief } from "./framework.js";

const plan = (brief: string, options: Parameters<typeof createAgentBuilderPlanFromBrief>[1] = {}) =>
  createAgentBuilderPlanFromBrief(brief, { id: "d", model: "echo", ...options });

describe("brief keywords match whole words", () => {
  // Each brief used to pick a template through a word that merely contains a keyword.
  it.each([
    ["Build a research agent that runs locally and cites papers.", "research"], // "locally" holds "call"
    ["Recall facts from past research notes.", "research"], // "recall" holds "call"
    ["Deliver a weekly sales report from our CRM.", "enterprise"], // "report" holds "repo", "deliver" holds "live"
    ["Summarize the latest company news every morning.", "enterprise"], // "latest" holds "test"
    ["Find a free resource for learning Spanish.", "enterprise"], // "resource" holds "source"
    ["Write a short poem about olives.", "enterprise"] // "olives" holds "live"
  ] as const)("%s -> %s", (brief, category) => {
    expect(plan(brief).category).toBe(category);
  });

  it("a word that only contains a keyword carries no signal", async () => {
    const { readBrief } = await import("./builder-brief-signals.js");
    for (const word of ["locally", "recall", "report", "latest", "resource", "olives", "deliver", "marketing", "filings", "caller"]) {
      expect(readBrief(`Help with ${word} work.`).matched, word).toEqual([]);
    }
  });

  it("plurals match every keyword, and -ed and -ing forms match the verbs", async () => {
    const { readBrief, wordMatches } = await import("./builder-brief-signals.js");
    expect(wordMatches("papers", "paper")).toBe(true);
    expect(wordMatches("pdfs", "pdf")).toBe(true);
    expect(wordMatches("cited", "cite")).toBe(true);
    expect(wordMatches("testing", "test")).toBe(true);
    expect(wordMatches("debugging", "debug")).toBe(true);
    expect(wordMatches("scheduling", "schedule")).toBe(true);
    expect(wordMatches("calls", "call")).toBe(true);
    expect(wordMatches("marketing", "market")).toBe(false);
    expect(readBrief("Review open pull requests.").matched).toEqual(["terminal"]);
    expect(readBrief("Run due diligence on a supplier.").matched).toEqual(["research"]);
  });

  it("a keyword in the brief's subject outweighs the same count after it", () => {
    // research: pdfs, cites, evidence after "that"; document: rfp and proposal, rfp in the subject.
    expect(plan("Build an RFP response agent that reads PDFs, cites evidence, drafts proposal answers, and requires approval.").category)
      .toBe("enterprise");
    expect(plan("Build a research agent that reads contracts.").category).toBe("research");
  });
});

describe("the category a caller names", () => {
  const categories: readonly AgentBuilderBriefCategory[] = ["personal", "enterprise", "realtime", "engineering", "research"];

  it("an explicit category wins over the brief's keywords", () => {
    for (const category of categories) {
      expect(plan("Build a coding agent that fixes failing tests in our repo.", { category }).category, category).toBe(category);
    }
  });

  it("createOmegaAppFromBrief takes the same category option", () => {
    const created = createOmegaAppFromBrief("Build a coding agent that fixes failing tests in our repo.", { category: "realtime", bundle: false });
    expect(created.plan.category).toBe("realtime");
  });

  it("defaultCategory applies when the brief matches no keyword", () => {
    for (const category of categories) {
      expect(plan("Build a reliable local agent for C Engineering.", { defaultCategory: category }).category, category).toBe(category);
    }
    expect(plan("Build a reliable local agent for C Engineering.").category).toBe("enterprise");
  });

  it("defaultCategory does not override a brief that names its category or asks for approval", async () => {
    const { briefCategory, readBrief } = await import("./builder-brief-signals.js");
    expect(plan("Answer phone calls for our clinic.", { defaultCategory: "research" }).category).toBe("realtime");
    expect(plan("Every action needs approval.", { defaultCategory: "personal" }).category).toBe("enterprise");
    expect(briefCategory(readBrief("Every action needs approval."), { category: "personal" })).toBe("personal");
  });

  it("each category's plan carries that category's tools", () => {
    const distinctive: Record<AgentBuilderBriefCategory, string> = {
      personal: "calendar_lookup",
      enterprise: "approval_request",
      realtime: "handoff_to_human",
      engineering: "terminal_exec",
      research: "web_search"
    };
    for (const category of categories) {
      expect(plan("Build a reliable local agent for Acme.", { category }).tools, category).toContain(distinctive[category]);
    }
  });
});

describe("category accuracy on a labelled brief set", () => {
  const set = JSON.parse(readFileSync(new URL("../test/fixtures/builder-brief-categories.json", import.meta.url), "utf8")) as {
    readonly briefs: readonly { readonly brief: string; readonly category: AgentBuilderBriefCategory }[];
  };

  it("holds at least 200 briefs, at least 40 per category", () => {
    expect(set.briefs.length).toBeGreaterThanOrEqual(200);
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(set.briefs.filter((row) => row.category === template.category).length, template.category).toBeGreaterThanOrEqual(40);
    }
  });

  it("picks the labelled category for at least 84% of the briefs", () => {
    const correct = set.briefs.filter((row) => plan(row.brief).category === row.category).length;
    const accuracy = correct / set.briefs.length;
    console.info(`brief category accuracy: ${correct}/${set.briefs.length} (${(accuracy * 100).toFixed(1)}%)`);
    expect(accuracy).toBeGreaterThanOrEqual(0.84);
  });
});

describe("builder brief scaffold descriptions", () => {
  it("never emits generator jargon (builder brief or Signals:) or double periods in instructions", () => {
    const built = plan("Build a reliable local agent for My Agent.");
    expect(built.agent.description).toBe("Build a reliable local agent for My Agent.");
    expect(built.agent.description).not.toMatch(/builder brief/i);
    expect(built.agent.description).not.toContain("Signals:");
    expect(built.agent.instructions).not.toContain("..");
    expect(built.workflow.metadata?.briefSignals).toEqual(built.signals);
  });

  it("keeps template descriptions clean and falls back to category description for empty briefs", () => {
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(template.agent.description ?? "").not.toMatch(/builder brief/i);
      expect(template.agent.description ?? "").not.toContain("Signals:");
    }
    const built = plan("Handles customer billing questions.");
    expect(built.agent.description).toBe("Handles customer billing questions.");
  });
});
