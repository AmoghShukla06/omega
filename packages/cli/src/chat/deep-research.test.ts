import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDeepResearchPrompt,
  deepResearchSlug,
  writeDeepResearchBrief,
} from "./deep-research.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("deep research brief", () => {
  it("builds the fixed evidence contract", () => {
    const prompt = buildDeepResearchPrompt("compare local research workflows", "2026-12-20");

    expect(prompt).toContain("## Summary");
    expect(prompt).toContain("## Findings");
    expect(prompt).toContain("## Conflicts");
    expect(prompt).toContain("## Unresolved");
    expect(prompt).toContain("explicit access date");
    expect(prompt).toContain("2026-12-20");
  });

  it("writes a slugged brief and verifies the bytes by reading it back", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-deep-research-"));
    temporaryDirectories.push(workspaceRoot);

    const receipt = await writeDeepResearchBrief({
      workspaceRoot,
      question: "What makes local research useful?",
      result:
        "## Summary\nLocal reports are portable.\n\n## Findings\nSource: https://example.test\nAccessed: 2026-12-20",
    });
    const file = await readFile(path.join(workspaceRoot, receipt.path), "utf8");

    expect(receipt).toMatchObject({
      protocol: "omega-chat-deep-research/v0",
      status: "written-and-read-back",
      path: `research/${deepResearchSlug("What makes local research useful?")}.md`,
      nonEmpty: true,
    });
    expect(file).toContain("## Conflicts");
    expect(file).toContain("## Unresolved");
    expect(receipt.bytes).toBe(Buffer.byteLength(file, "utf8"));
  });

  it("keeps an existing brief and writes a repeat question beside it", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-deep-research-"));
    temporaryDirectories.push(workspaceRoot);
    const question = "What makes local research useful?";
    const edited = path.join(workspaceRoot, "research", `${deepResearchSlug(question)}.md`);
    await mkdir(path.dirname(edited), { recursive: true });
    await writeFile(edited, "# My edited brief\n", "utf8");

    const receipt = await writeDeepResearchBrief({
      workspaceRoot,
      question,
      result: "## Summary\nSecond run.",
    });

    expect(await readFile(edited, "utf8")).toBe("# My edited brief\n");
    expect(receipt.path).toBe(`research/${deepResearchSlug(question)}-2.md`);
    expect(await readFile(path.join(workspaceRoot, receipt.path), "utf8")).toContain("Second run.");
  });
});
