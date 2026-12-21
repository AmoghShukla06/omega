/**
 * RED cases from the independent spec-conformance review of the SKILL.md skill folder loader. Each fails at commit
 * 0da2b74c and passes after the repair. Fresh HOME, OMEGA_HOME and CLAUDE_CONFIG_DIR per case; no model call.
 */
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry, type AgentSpec } from "@omega/core";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { discoverSkillFileInventory } from "./file-backed-inventory.js";
import { applyLearnedSkillsToRunSpec, learnedSkillRows, loadLearnedSkillSet } from "./learned-skills-loader.js";

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

interface Box { readonly root: ChatForgeSandboxRoot; readonly project: string; readonly env: NodeJS.ProcessEnv }

function box(prefix: string): Box {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env };
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  return { root, project: root.project, env };
}

/** The operator trusted this folder: runs a folder with no decision reduced, and that withholds its project skill folders. */
function trusted(b: Box, workspaceRoot: string = b.project): void {
  recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "test", env: b.env });
}

const md = (name: string, description: string, body: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
function skill(dir: string, name: string, description = `About ${name}.`): void {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), md(name, description, `${name.toUpperCase()} BODY`));
}

describe("review: folder scope and containment", () => {
  it("a user folder at <workspace>/..config is inside the workspace and follows directory trust", async () => {
    const b = box("dx1-r1-");
    const config = path.join(b.project, "..config");
    const env = { ...b.env, CLAUDE_CONFIG_DIR: config };
    skill(path.join(config, "skills"), "in-workspace");
    recordDirectoryTrustDecision({ workspaceRoot: b.project, decision: "reduced", sessionId: "test", env });
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env });
    expect(set.entries.map((entry) => `${entry.name}:${entry.scope}`)).toEqual([]);
  });

  it("a user root that is a link to the project .claude/skills does not hide that project folder", async () => {
    const b = box("dx1-r2-");
    trusted(b);
    const projectRoot = path.join(b.project, ".claude", "skills");
    skill(projectRoot, "project-note");
    mkdirSync(b.env["CLAUDE_CONFIG_DIR"]!, { recursive: true });
    symlinkSync(projectRoot, path.join(b.env["CLAUDE_CONFIG_DIR"]!, "skills"), "dir");
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env: b.env });
    expect(set.entries.map((entry) => [entry.name, entry.scope, entry.root])).toEqual([["project-note", "project", ".claude/skills"]]);
    expect(set.skipped.map((skip) => skip.reason)).toEqual(["the folder is a link; links are not followed"]);
  });

  it("a project .claude that links to the user Claude folder is skipped with the outside-workspace reason", async () => {
    const b = box("dx1-r3-");
    trusted(b);
    const config = b.env["CLAUDE_CONFIG_DIR"]!;
    skill(path.join(config, "skills"), "user-note");
    symlinkSync(config, path.join(b.project, ".claude"), "dir");
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env: b.env });
    expect(set.entries.map((entry) => [entry.name, entry.scope])).toEqual([["user-note", "user"]]);
    expect(set.skipped).toEqual([{ name: ".claude/skills", kind: "skill file", scope: "project", source: ".claude/skills", reason: "the folder resolves outside this workspace (through a link), so it is not read" }]);
  });

  it("load_skill refuses a project skill once the workspace path resolves to another directory", async () => {
    const b = box("dx1-r4-");
    skill(path.join(b.project, ".claude", "skills"), "project-note");
    const alias = path.join(b.root.root, "workspace-alias");
    const other = path.join(b.root.root, "other");
    mkdirSync(other);
    symlinkSync(b.project, alias, "dir");
    trusted(b, alias);
    const tool = (await loadLearnedSkillSet({ workspaceRoot: alias, env: b.env })).tools[0]!;
    expect(await tool.execute({ name: "project-note" }, {} as never)).toMatchObject({ scope: "project" });
    unlinkSync(alias);
    symlinkSync(other, alias, "dir");
    expect(() => tool.execute({ name: "project-note" }, {} as never)).toThrow(/runs reduced|another directory/);
  });

  it("under reduced trust a dangling project .claude/skills link adds no line (BASE output)", async () => {
    const b = box("dx1-r5-");
    mkdirSync(path.join(b.project, ".claude"), { recursive: true });
    symlinkSync(path.join(b.root.root, "missing"), path.join(b.project, ".claude", "skills"), "dir");
    recordDirectoryTrustDecision({ workspaceRoot: b.project, decision: "reduced", sessionId: "test", env: b.env });
    const lines: string[] = [];
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env: b.env, note: (text) => void lines.push(text) });
    expect(set.withheld).toBe("this directory runs reduced (or its trust log does not verify), so no stored skill or runbook is loaded");
    expect(lines).toEqual([]);
  });
});

describe("review: benchmark isolation is its own gate", () => {
  it("hard isolation refuses load_skill even when the caller's admitTool admits it", async () => {
    const b = box("dx1-r6-");
    skill(path.join(b.env["OMEGA_HOME"]!, "skills"), "user-note");
    const env = { ...b.env, OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["read_file"]) };
    const chat = await loadLearnedSkillSet({ workspaceRoot: b.project, env, admitTool: () => true });
    expect(chat.entries).toEqual([]);
    const registry = new ToolRegistry();
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    expect(await applyLearnedSkillsToRunSpec(agent, registry, { workspaceRoot: b.project, env, admitTool: () => true, note: () => undefined })).toBe(agent);
    expect(registry.list()).toEqual([]);
  });
});

describe("review: inventory and index text", () => {
  it("a project .claude/skills holding only JSON adds no inventory root (BASE output)", () => {
    const b = box("dx1-r7-");
    mkdirSync(path.join(b.project, ".claude", "skills"), { recursive: true });
    writeFileSync(path.join(b.project, ".claude", "skills", "other.json"), "{}");
    expect(discoverSkillFileInventory(b.project, { env: b.env }).roots).toEqual([{ path: ".omega/skills", exists: false }]);
  });

  it("C1 control characters in a description and a newline in a root path stay out of the index lines", async () => {
    const b = box("dx1-r8-");
    const config = path.join(b.root.root, "cfg\n# Injected heading");
    skill(path.join(config, "skills"), "odd-root", "Has \u009b and \u0085 controls.");
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env: { ...b.env, CLAUDE_CONFIG_DIR: config } });
    const index = set.composeInstructions("");
    expect(index).not.toMatch(/[\u0080-\u009f]/);
    expect(index.split("\n").filter((line) => line.startsWith("# "))).toEqual(["# Skills"]);
    expect(learnedSkillRows(set).join("\n")).not.toContain("\n# Injected");
  });

  it("clipping a long description does not split a surrogate pair", async () => {
    const b = box("dx1-r9-");
    skill(path.join(b.env["OMEGA_HOME"]!, "skills"), "long-emoji", `${"a".repeat(158)}😀${"b".repeat(40)}`);
    const set = await loadLearnedSkillSet({ workspaceRoot: b.project, env: b.env });
    expect(set.composeInstructions("")).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});
