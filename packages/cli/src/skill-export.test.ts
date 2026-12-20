import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportCommand } from "./export-command.js";

function definition() {
  return {
    schemaVersion: "omega-workforce-agent/v1",
    agent: {
      name: "Skill carrier",
      role: "Writer",
      purpose: "Help.",
      responsibilities: [],
      workMode: "on_demand",
    },
    notCarried: [{ item: "Skills", reason: "Skills belong to the original workspace's library." }],
  };
}

function writeSkill(root: string, name: string, description: string, body: string): void {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
  );
}

describe("workspace skill export", () => {
  it("copies workspace and applied learned skills as plain SKILL.md folders", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-skill-export-"));
    try {
      const workspaceSkills = path.join(root, ".omega", "skills");
      writeSkill(
        path.join(workspaceSkills),
        "workspace-writer",
        "Writes clearly",
        "Use short sentences.",
      );
      mkdirSync(path.join(root, ".omega"), { recursive: true });
      writeFileSync(
        path.join(root, ".omega", "learning-skills.json"),
        JSON.stringify({
          version: 1,
          skills: [
            {
              id: "learned-1",
              sourceReviewId: "review-1",
              manifest: {
                name: "Learned helper",
                description: "A reusable helper",
                instructions: "Check the result before replying.",
              },
            },
          ],
        }),
      );
      writeFileSync(
        path.join(root, ".omega", "learning-reviews.json"),
        JSON.stringify({
          version: 1,
          reviews: [
            {
              id: "review-1",
              status: "applied",
              metadata: { appliedRecordId: "learned-1" },
            },
          ],
        }),
      );
      const definitionFile = path.join(root, "omega-agent.json"),
        output = path.join(root, "exported");
      writeFileSync(definitionFile, JSON.stringify(definition()));
      const printed: string[] = [];

      expect(
        exportCommand(
          ["--definition", definitionFile, "--out", output, "--with-skills", "--json"],
          {
            cwd: root,
            print: (line) => printed.push(line),
          },
        ),
      ).toBe(0);

      const workspaceFile = path.join(output, ".omega", "skills", "workspace-writer", "SKILL.md");
      const learnedFile = path.join(output, ".omega", "skills", "learned-helper", "SKILL.md");
      expect(readFileSync(workspaceFile, "utf8")).toContain("Use short sentences.");
      expect(readFileSync(learnedFile, "utf8")).toContain("Check the result before replying.");
      expect(JSON.parse(readFileSync(path.join(output, "skills.json"), "utf8"))).toEqual({
        skills: [
          {
            name: "workspace-writer",
            source: ".omega/skills/workspace-writer/SKILL.md",
            path: ".omega/skills/workspace-writer/SKILL.md",
          },
          {
            name: "learned-helper",
            source: ".omega/learning-skills.json (learned-1)",
            path: ".omega/skills/learned-helper/SKILL.md",
          },
        ],
      });
      expect(readFileSync(path.join(output, "README.md"), "utf8")).toContain(
        "2 workspace and reviewed learned skills copied to .omega/skills/.",
      );
      expect(readFileSync(path.join(output, "README.md"), "utf8")).not.toContain(
        "Skills: Skills belong to the original workspace's library.",
      );
      expect(readdirSync(path.join(output, ".omega", "skills")).sort()).toEqual([
        "learned-helper",
        "workspace-writer",
      ]);
      expect(JSON.parse(printed[0]!).files).toContain(workspaceFile);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not copy skills unless explicitly requested", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-skill-export-"));
    try {
      writeSkill(
        path.join(root, ".claude", "skills"),
        "workspace-writer",
        "Writes clearly",
        "Use short sentences.",
      );
      const definitionFile = path.join(root, "omega-agent.json"),
        output = path.join(root, "exported");
      writeFileSync(definitionFile, JSON.stringify(definition()));
      expect(
        exportCommand(["--definition", definitionFile, "--out", output], {
          cwd: root,
          print: () => undefined,
        }),
      ).toBe(0);
      expect(readdirSync(output).sort()).not.toContain(".omega");
      expect(JSON.parse(readFileSync(path.join(output, "skills.json"), "utf8"))).toEqual({
        skills: [],
        notCarried: "Skills are not part of the archive; reconnect them in the workspace.",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
