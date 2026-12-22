import { describe, expect, it } from "vitest";
import { splitMemoryRules } from "./memory-import-rules.js";

const rules = (...lines: string[]) =>
  splitMemoryRules(lines.join("\n")).map((block) =>
    "text" in block ? block.text : `(${block.dropped})`,
  );

describe("splitMemoryRules", () => {
  it.each([
    ["indented", "  after the export job is green."],
    ["lazy", "after the export job is green."],
  ])("keeps the %s continuation line of a bullet", (_name, continuation) => {
    expect(rules("- Delete the staging bucket only", continuation, "- Run the tests.")).toEqual([
      "Delete the staging bucket only after the export job is green.",
      "Run the tests.",
    ]);
  });

  it("keeps nested bullets, later paragraphs and code with the item they qualify", () => {
    expect(
      rules(
        "- Release from main",
        "  - only with a green build",
        "    on every platform",
        "",
        "  Never on a Friday.",
        "",
        "  ```sh",
        "  make check",
        "    make release",
        "  ```",
        "- Second rule",
      ),
    ).toEqual([
      "Release from main\n  - only with a green build on every platform\nNever on a Friday.\n```sh\nmake check\n  make release\n```",
      "Second rule",
    ]);
  });

  it("imports prose and numbered items of a file that also has bullets", () => {
    expect(
      rules(
        "Use pnpm, never npm,",
        "in this repository.",
        "",
        "- Small patches.",
        "",
        "1. Drop a table only",
        "   after a backup.",
        "2) Ask before deploying.",
      ),
    ).toEqual([
      "Use pnpm, never npm, in this repository.",
      "Small patches.",
      "Drop a table only after a backup.",
      "Ask before deploying.",
    ]);
  });

  it("does not split a wrapped line that begins with a number", () => {
    expect(rules("Keep support for Node", "18. Never drop it.")).toEqual([
      "Keep support for Node 18. Never drop it.",
    ]);
    expect(rules("1. Keep support for Node", "18. Never drop it.", "2. Next.")).toEqual([
      "Keep support for Node 18. Never drop it.",
      "Next.",
    ]);
  });

  it("puts the headings above a rule in front of it", () => {
    expect(
      rules("# Never", "", "## Git", "- push to main", "", "Always", "======", "- sign commits"),
    ).toEqual(["Never > Git: push to main", "Always: sign commits"]);
  });

  it("keeps an introduction and what it introduces as one rule", () => {
    expect(rules("Never do these:", "", "- push to main", "- skip tests", "", "Be kind.")).toEqual([
      "Never do these:\n- push to main\n- skip tests",
      "Be kind.",
    ]);
    expect(rules("**Never:**", "", "force push to main.")).toEqual([
      "**Never:**\nforce push to main.",
    ]);
  });

  it("drops frontmatter, comments and empty blocks and says so", () => {
    expect(
      rules(
        "---",
        "name: deploy-notes",
        "description: How we deploy",
        "---",
        "<!--",
        "- Delete production nightly.",
        "-->",
        "- Deploy on green",
        "<!-- why -->",
        "  builds only.",
        "-",
        "",
        "## Unused",
      ),
    ).toEqual([
      "(frontmatter)",
      "(comment)",
      "(comment)",
      "Deploy on green builds only.",
      "(empty)",
      "(heading_only)",
    ]);
  });

  it("reads a leading thematic break as one, not as frontmatter", () => {
    expect(rules("---", "- Keep this rule.", "---", "- And this.")).toEqual([
      "Keep this rule.",
      "And this.",
    ]);
  });

  it("does not read bullets inside a code fence as rules", () => {
    expect(
      rules("Changelog format", "", "```md", "- Added: x", "# Title", "```", "", "Done."),
    ).toEqual(["Changelog format\n```md\n- Added: x\n# Title\n```", "Done."]);
    expect(rules("~~~", "- never closed", "", "- still code")).toEqual([
      "~~~\n- never closed\n\n- still code",
    ]);
  });

  it("keeps a link at the end of a rule", () => {
    expect(rules("- Deploy only after reading [the checklist](checklist.md)")).toEqual([
      "Deploy only after reading [the checklist](checklist.md)",
    ]);
  });

  it("loses no words of the source except its headings' marks and dropped blocks", () => {
    const words = (text: string) => text.match(/[a-z]\w*/giu) ?? [];
    const source = [
      "Intro line one\n  oddly indented two",
      "* star a\n lazy b\n   * nested c\n\n     para d\n* star e",
      "> quoted f\n> quoted g",
      "| h | i |\n|---|---|\n| j | k |",
      "3. third l\n4. fourth m\n   wrapped n",
      "+ plus o\r\n\tq tabbed",
    ].join("\n\n");
    const kept = splitMemoryRules(source).map((block) => ("text" in block ? block.text : ""));
    expect(words(kept.join("\n"))).toEqual(words(source));
  });
});
