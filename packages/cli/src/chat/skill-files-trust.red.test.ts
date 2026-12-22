/**
 * Project SKILL.md folders in a directory that is not trusted. The grade: in a clone with no trust decision, "run
 * reduced" on the start trust card left the project skill's name and description in the model's index and listed it
 * as loaded in `/skills`; only the `load_skill` body was withheld. The rule: while the directory runs reduced (saved,
 * held for the session, or a trust log that does not verify) a project skill is out of the index text, out of the
 * names `load_skill` takes, and listed in `/skills` as withheld by folder and path, without its description. User
 * folders load in every trust state. Fresh HOME, OMEGA_HOME and CLAUDE_CONFIG_DIR per case; no model call.
 * The load-time reduced rows of (a), the `omega run` row of (a), (d) and (e) are guards: the loader read trust at load
 * at the base commit too, so they pass there by design.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry, type AgentSpec } from "@omega/core";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "./directory-trust.js";
import { applyLearnedSkillsToRunSpec, learnedSkillRows, loadLearnedSkillSet, type LearnedSkillSet } from "./learned-skills-loader.js";

/** The project skill: its folder name differs from its front-matter name, so a folder listing cannot pass for the index. */
const PROJECT_FOLDER = "notes-folder";
const PROJECT_NAME = "quokka-notes";
const PROJECT_DESCRIPTION = "Draft QUOKKA-DESC release notes from the repository.";
const PROJECT_BODY = "QUOKKA-BODY: list user-visible changes.";
const USER_NAME = "commit-style";
const USER_DESCRIPTION = "Write commit messages in the house style.";
const WITHHELD_REASON = "this directory runs reduced (or its trust log does not verify), so its project skill folders are kept out of the index and load_skill";

interface Sandbox { readonly root: ChatForgeSandboxRoot; readonly project: string; readonly omegaHome: string; readonly env: NodeJS.ProcessEnv }

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

function sandbox(prefix: string): Sandbox {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env };
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  return { root, project: root.project, omegaHome: root.env["OMEGA_HOME"]!, env };
}

const md = (name: string, description: string, body: string): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

/** The operator trusted this folder: runs a folder with no decision reduced, and that withholds its project skill folders. */
function trusted(box: Sandbox): void {
  recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
}

function withProjectSkill(box: Sandbox): void {
  write(path.join(box.project, ".claude", "skills"), PROJECT_FOLDER, md(PROJECT_NAME, PROJECT_DESCRIPTION, PROJECT_BODY));
}

function withUserSkill(box: Sandbox): void {
  write(path.join(box.omegaHome, "skills"), USER_NAME, md(USER_NAME, USER_DESCRIPTION, "Subject under 60 characters."));
}

/** The names `load_skill` takes, as the model's tool schema gives them (read through JSON, as a request carries it). */
function toolNames(set: LearnedSkillSet): readonly string[] {
  const tool = set.tools[0];
  if (tool === undefined) return [];
  const schema = JSON.parse(JSON.stringify(tool.inputSchema)) as { properties?: { name?: { enum?: string[] } } };
  return schema.properties?.name?.enum ?? [];
}

function expectNoProjectText(text: string): void {
  expect(text).not.toContain(PROJECT_NAME);
  expect(text).not.toContain("QUOKKA-DESC");
  expect(text).not.toContain("QUOKKA-BODY");
}

function expectWithheldRow(rows: readonly string[]): void {
  const joined = rows.join("\n");
  expect(rows.some((row) => row.includes("withheld, not loaded") && row.includes(WITHHELD_REASON) && row.includes(`.claude/skills/${PROJECT_FOLDER}/SKILL.md`))).toBe(true);
  expect(joined).not.toContain("QUOKKA-DESC");
  expect(rows.some((row) => row.startsWith(`  • ${PROJECT_NAME}`))).toBe(false);
}

describe("(a) untrusted and reduced: the project skill is out of the index and out of load_skill", () => {
  it("held reduced for the session after the index was built (the trust card's run reduced), with a user skill", async () => {
    const box = sandbox("dx1-t-a1-");
    trusted(box);
    withProjectSkill(box);
    withUserSkill(box);
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("")).toContain(PROJECT_NAME);
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    expectNoProjectText(set.composeInstructions(""));
    expect(set.composeInstructions("")).toContain(`- ${USER_NAME} (skill file · user `);
    expect(toolNames(set)).toEqual([USER_NAME]);
    expect(() => set.tools[0]!.execute({ name: PROJECT_NAME }, {} as never)).toThrow(/runs reduced/);
    expect(set.entries.map((entry) => entry.name)).toEqual([USER_NAME]);
  });

  it("saved reduced after the index was built, with no user skill: the index is empty and load_skill lists no name", async () => {
    const box = sandbox("dx1-t-a2-");
    trusted(box);
    withProjectSkill(box);
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("X")).toContain(PROJECT_NAME);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    expect(set.composeInstructions("X")).toBe("X");
    expect(toolNames(set)).toEqual([]);
    expectNoProjectText(JSON.stringify(set.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))));
  });

  it("reduced at load (guard): the index and load_skill hold the user skill only", async () => {
    const box = sandbox("dx1-t-a3-");
    withProjectSkill(box);
    withUserSkill(box);
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expectNoProjectText(set.composeInstructions(""));
    expect(toolNames(set)).toEqual([USER_NAME]);
  });

  it("omega run in a reduced folder (guard): the run's instructions and load_skill hold the user skill only", async () => {
    const box = sandbox("dx1-t-a4-");
    withProjectSkill(box);
    withUserSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const tools = new ToolRegistry();
    const notes: string[] = [];
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    const next = await applyLearnedSkillsToRunSpec(agent, tools, { workspaceRoot: box.project, env: box.env, note: (text) => void notes.push(text) });
    expectNoProjectText(next.instructions ?? "");
    expectNoProjectText(notes.join(""));
    const schema = JSON.parse(JSON.stringify(tools.get("load_skill")!.inputSchema)) as { properties: { name: { enum?: string[] } } };
    expect(schema.properties.name.enum).toEqual([USER_NAME]);
  });
});

describe("(b) /skills lists a withheld project skill as withheld and not loaded", () => {
  it("reduced at load with no user skill: the folder and path are listed with the reason, without the description", async () => {
    const box = sandbox("dx1-t-b1-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const rows = learnedSkillRows(await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env }));
    expectWithheldRow(rows);
    expect(rows.some((row) => row.includes(`✗ ${PROJECT_FOLDER} — withheld, not loaded`))).toBe(true);
  });

  it("held reduced after the index was built: the project skill moves from loaded to withheld", async () => {
    const box = sandbox("dx1-t-b2-");
    trusted(box);
    withProjectSkill(box);
    withUserSkill(box);
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(learnedSkillRows(set).some((row) => row.startsWith(`  • ${PROJECT_NAME}`))).toBe(true);
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    const rows = learnedSkillRows(set);
    expectWithheldRow(rows);
    expect(rows.some((row) => row.startsWith(`  • ${USER_NAME} — ${USER_DESCRIPTION}`))).toBe(true);
  });
});

describe("(d) control: a trusted folder loads the project skill", () => {
  it("trusted: the index, load_skill and /skills carry the project skill", async () => {
    const box = sandbox("dx1-t-d-");
    withProjectSkill(box);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("")).toContain(`- ${PROJECT_NAME} (skill file · project .claude/skills): ${PROJECT_DESCRIPTION}`);
    expect(toolNames(set)).toEqual([PROJECT_NAME]);
    expect(((await set.tools[0]!.execute({ name: PROJECT_NAME }, {} as never)) as { text: string }).text).toContain(PROJECT_BODY);
    const rows = learnedSkillRows(set);
    expect(rows.some((row) => row.startsWith(`  • ${PROJECT_NAME} — ${PROJECT_DESCRIPTION}`))).toBe(true);
    expect(rows.join("\n")).not.toContain("withheld, not loaded");
  });
});

describe("(e) control: a user skill loads in a folder that is not trusted", () => {
  it("held reduced at load: the user skill is in the index, in load_skill and loaded in /skills", async () => {
    const box = sandbox("dx1-t-e-");
    withUserSkill(box);
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.composeInstructions("")).toContain(`- ${USER_NAME} (skill file · user `);
    expect(toolNames(set)).toEqual([USER_NAME]);
    expect(((await set.tools[0]!.execute({ name: USER_NAME }, {} as never)) as { text: string }).text).toContain("Subject under 60 characters.");
    expect(learnedSkillRows(set).some((row) => row.startsWith(`  • ${USER_NAME} — ${USER_DESCRIPTION}`))).toBe(true);
  });
});
