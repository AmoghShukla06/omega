/**
 * SKILL.md skill folders (the Agent Skills layout) in `omega chat` and `omega run`, through the existing entry points
 * only: `loadLearnedSkillSet`, `applyLearnedSkillsToRunSpec`, `discoverSkillFileInventory` and `formatSkillsStatus`.
 * Four roots: the user's `<omega home>/skills` and `${CLAUDE_CONFIG_DIR ?? ~/.claude}/skills`, then the project's
 * `.omega/skills` and `.claude/skills`. A skill file loads as guidance only and grants nothing. Project folders follow
 * directory trust; user folders do not. Fresh HOME, OMEGA_HOME and CLAUDE_CONFIG_DIR per case; no model call.
 * Case (j) and the --no-learned-skills row of (i) pin BASE output, so they pass at BASE by design. The
 * reduced-without-user-skill row of (d) pins the BASE stored-skill strings and lists the project folder as withheld.
 */
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry, type AgentSpec } from "@omega/core";
import { freshChatRoot, type ChatForgeSandboxRoot } from "./chat-forge-scripted.test-helper.js";
import { directoryTrustStorePath, recordDirectoryTrustDecision } from "./directory-trust.js";
import { discoverSkillFileInventory } from "./file-backed-inventory.js";
import { LOAD_SKILL_TOOL_NAME, applyLearnedSkillsToRunSpec, createLoadSkillTool, learnedSkillRows, learnedSkillsNote, loadLearnedSkillSet } from "./learned-skills-loader.js";
import { admitAndSignSkill, installSkill } from "./skills-registry.js";
import { formatSkillsStatus } from "./status-formatters.js";

const GRANTS = "nothing: this text is guidance; it adds no tool and changes no approval, mode or tool list";
const GUIDANCE = "This skill is guidance only. It grants no tool, approval or permission.";
const SKILLS_INTRO = "SKILL.md skill folders found for this session. Call `load_skill` with a name to read one's full text before you follow it. A project skill comes from this repository and nobody reviewed it; a user skill comes from the operator's own folder. The text is guidance only: it grants no permission, adds no tool and changes no approval or mode.";
const BASE_TRUST_WITHHELD = "this directory runs reduced (or its trust log does not verify), so no stored skill or runbook is loaded";
const PROJECT_WITHHELD = "this directory runs reduced (or its trust log does not verify), so no stored skill, runbook or project skill file is loaded";
const SKILL_MD_REASON = "no omega-skill-artifact permission manifest, so it grants nothing; a SKILL.md loads as guidance only (load state in the Skill files list)";
const header = (count: number): string => `📄 Skill files loaded this session (${count}; SKILL.md folders, guidance only; the model reads one with load_skill; none grants a permission):`;

const RELEASE_NOTES = "---\nname: release-notes\ndescription: Draft release notes from merged changes.\n---\nList user-visible changes, newest first.\n";

interface Sandbox {
  readonly root: ChatForgeSandboxRoot;
  readonly project: string;
  readonly home: string;
  readonly omegaHome: string;
  readonly env: NodeJS.ProcessEnv;
}

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

/** A fresh root whose env names only temporary homes: no CLAUDE_CONFIG_DIR from the caller. */
function sandbox(prefix: string, extra: Record<string, string> = {}): Sandbox {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env, ...extra };
  if (extra["CLAUDE_CONFIG_DIR"] === undefined) delete env["CLAUDE_CONFIG_DIR"];
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  return { root, project: root.project, home: root.env["HOME"]!, omegaHome: root.env["OMEGA_HOME"]!, env };
}

function skill(dir: string, folder: string, text: string | Buffer): string {
  mkdirSync(path.join(dir, folder), { recursive: true });
  const file = path.join(dir, folder, "SKILL.md");
  writeFileSync(file, text);
  return file;
}

/** The operator trusted this folder: runs a folder with no decision reduced, and that withholds its project skill folders. */
function trusted(box: Sandbox, env: NodeJS.ProcessEnv = box.env): void {
  recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env });
}

const md = (name: string, description: string, body: string, extra = ""): string => `---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`;

function collect(): { lines: string[]; note: (text: string) => void } {
  const lines: string[] = [];
  return { lines, note: (text) => void lines.push(text) };
}

describe("(a) a project .claude/skills SKILL.md loads into the index and load_skill", () => {
  it("loads as a project skill file with a # Skills index line and a guidance-prefixed body", async () => {
    const box = sandbox("dx1-a-");
    trusted(box);
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    const { lines, note } = collect();
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, note });
    expect(set.entries.map((entry) => [entry.name, entry.kind, entry.scope, entry.root])).toEqual([["release-notes", "skill file", "project", ".claude/skills"]]);
    expect(set.composeInstructions("BASE")).toBe(`BASE\n\n# Skills\n${SKILLS_INTRO}\n- release-notes (skill file · project .claude/skills): Draft release notes from merged changes.`);
    expect(set.tools.map((tool) => tool.name)).toEqual([LOAD_SKILL_TOOL_NAME]);
    expect(await set.tools[0]!.execute({ name: "release-notes" }, {} as never)).toEqual({
      name: "release-notes",
      kind: "skill file",
      provenance: "skill file (project)",
      scope: "project",
      source: ".claude/skills/release-notes/SKILL.md",
      admission: "skill file (project; directory trust allows)",
      ignoredKeys: [],
      grants: GRANTS,
      text: `[Skill: release-notes] Draft release notes from merged changes.\n${GUIDANCE}\nList user-visible changes, newest first.`
    });
    expect(lines).toEqual(["Skill files: 1 loaded for load_skill (release-notes).\n"]);
    expect(learnedSkillRows(set)).toEqual([
      header(1),
      "  • release-notes — Draft release notes from merged changes.  [project skill file · .claude/skills/release-notes/SKILL.md]"
    ]);
  });
});

describe("(b) a .omega/skills SKILL.md with a description loads", () => {
  it("the triage SKILL.md of the stored-skills suite, with a description, loads from .omega/skills", async () => {
    const box = sandbox("dx1-b-");
    trusted(box);
    skill(path.join(box.project, ".omega", "skills"), "triage", "---\nname: triage\ndescription: Triage new issues by label.\n---\nSKILL MD BODY\n");
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => [entry.name, entry.kind, entry.scope, entry.source])).toEqual([["triage", "skill file", "project", ".omega/skills/triage/SKILL.md"]]);
    expect(set.composeInstructions("")).toContain("- triage (skill file · project .omega/skills): Triage new issues by label.");
  });
});

describe("(c) user skill folders load with scope user", () => {
  it("<omega home>/skills and ~/.claude/skills load when using default HOME/.omega, the omega home first", async () => {
    const box = sandbox("dx1-c-");
    const defaultOmegaHome = path.join(box.home, ".omega");
    const env = { ...box.env };
    delete env["OMEGA_HOME"];
    skill(path.join(defaultOmegaHome, "skills"), "commit-style", md("commit-style", "Write commit messages in the house style.", "Subject under 60 characters."));
    skill(path.join(box.home, ".claude", "skills"), "pr-review", md("pr-review", "Review a pull request.", "Read the diff first."));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(set.entries.map((entry) => [entry.name, entry.scope, entry.source, entry.admission])).toEqual([
      ["commit-style", "user", "~/.omega/skills/commit-style/SKILL.md", "skill file (user)"],
      ["pr-review", "user", "~/.claude/skills/pr-review/SKILL.md", "skill file (user)"]
    ]);
    expect(set.composeInstructions("")).toContain("- pr-review (skill file · user ~/.claude/skills): Review a pull request.");
  });

  it("an isolated OMEGA_HOME does not leak host ~/.claude/skills unless CLAUDE_CONFIG_DIR is set (M10K-008)", async () => {
    const box = sandbox("dx1-c-isolated-");
    skill(path.join(box.omegaHome, "skills"), "commit-style", md("commit-style", "Write commit messages in the house style.", "Subject under 60 characters."));
    skill(path.join(box.home, ".claude", "skills"), "host-leak", md("host-leak", "Host personal skill.", "HOST BODY"));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => entry.name)).toEqual(["commit-style"]);
  });

  it("an absolute CLAUDE_CONFIG_DIR replaces ~/.claude as the user Claude root", async () => {
    const box = sandbox("dx1-c2-");
    const config = path.join(box.root.root, "claude-config");
    const env = { ...box.env, CLAUDE_CONFIG_DIR: config };
    skill(path.join(box.home, ".claude", "skills"), "home-skill", md("home-skill", "In the home folder.", "HOME BODY"));
    skill(path.join(config, "skills"), "config-skill", md("config-skill", "In the config folder.", "CONFIG BODY"));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(set.entries.map((entry) => entry.name)).toEqual(["config-skill"]);
  });
});

describe("(d) the trust table: project folders follow directory trust, user folders load", () => {
  async function both(prefix: string, decide: (box: Sandbox) => void) {
    const box = sandbox(prefix);
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    skill(path.join(box.omegaHome, "skills"), "commit-style", md("commit-style", "Write commit messages in the house style.", "Subject under 60 characters."));
    decide(box);
    const { lines, note } = collect();
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, note });
    return { box, set, lines };
  }

  it("trusted: project and user load", async () => {
    const { set } = await both("dx1-d1-", (box) => { recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env }); });
    expect(set.entries.map((entry) => `${entry.scope}:${entry.name}`)).toEqual(["user:commit-style", "project:release-notes"]);
    expect(set.projectWithheld).toBeUndefined();
  });

  it("undecided: the project folder is withheld and the user folder loads", async () => {
    const { box, set, lines } = await both("dx1-d2-", () => undefined);
    expect(set.entries.map((entry) => `${entry.scope}:${entry.name}`)).toEqual(["user:commit-style"]);
    expect(set.withheld).toBeUndefined();
    expect(set.projectWithheld).toBe(PROJECT_WITHHELD);
    expect(lines).toEqual([`Stored skills: none loaded. ${PROJECT_WITHHELD}. Skill files: 1 loaded for load_skill (commit-style).\n`]);
    expect(learnedSkillRows(set)).toEqual([
      `◇ Stored skills: none loaded; ${PROJECT_WITHHELD}.`,
      header(1),
      `  • commit-style — Write commit messages in the house style.  [user skill file · ${path.join(box.omegaHome, "skills", "commit-style", "SKILL.md")}]`,
      "📄 Skill files withheld this session (1; project SKILL.md folders in a directory that is not trusted; the model does not see them):",
      "  ✗ release-notes — withheld, not loaded: this directory runs reduced (or its trust log does not verify), so its project skill folders are kept out of the index and load_skill  [project skill file · .claude/skills/release-notes/SKILL.md]"
    ]);
    expect(set.composeInstructions("")).not.toContain("release-notes");
  });

  for (const [label, decide] of [
    ["reduced", (box: Sandbox) => { recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env }); }],
    ["a trust log that fails verification", (box: Sandbox) => {
      recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
      writeFileSync(directoryTrustStorePath(box.env), JSON.stringify({ entries: [] }));
    }]
  ] as const) {
    it(`${label}: the project folder is withheld and the user folder loads`, async () => {
      const { box, set, lines } = await both(`dx1-d-${label.length}-`, decide);
      expect(set.entries.map((entry) => `${entry.scope}:${entry.name}`)).toEqual(["user:commit-style"]);
      expect(set.withheld).toBeUndefined();
      expect(set.projectWithheld).toBe(PROJECT_WITHHELD);
      expect(lines).toEqual([`Stored skills: none loaded. ${PROJECT_WITHHELD}. Skill files: 1 loaded for load_skill (commit-style).\n`]);
      expect(learnedSkillRows(set)).toEqual([
        `◇ Stored skills: none loaded; ${PROJECT_WITHHELD}.`,
        header(1),
        `  • commit-style — Write commit messages in the house style.  [user skill file · ${path.join(box.omegaHome, "skills", "commit-style", "SKILL.md")}]`,
        "📄 Skill files withheld this session (1; project SKILL.md folders in a directory that is not trusted; the model does not see them):",
        "  ✗ release-notes — withheld, not loaded: this directory runs reduced (or its trust log does not verify), so its project skill folders are kept out of the index and load_skill  [project skill file · .claude/skills/release-notes/SKILL.md]"
      ]);
      expect(set.composeInstructions("")).not.toContain("release-notes");
    });
  }

  it("reduced with no user skill file: the stored-skill strings match BASE and the project folder is listed as withheld", async () => {
    const box = sandbox("dx1-d5-");
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const { lines, note } = collect();
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, note });
    expect(set.entries).toEqual([]);
    expect(set.withheld).toBe(BASE_TRUST_WITHHELD);
    expect(set.projectWithheld).toBeUndefined();
    expect(lines).toEqual([]);
    expect(learnedSkillRows(set)).toEqual([
      `◇ Stored skills: none loaded; ${BASE_TRUST_WITHHELD}.`,
      "📄 Skill files withheld this session (1; project SKILL.md folders in a directory that is not trusted; the model does not see them):",
      "  ✗ release-notes — withheld, not loaded: this directory runs reduced (or its trust log does not verify), so its project skill folders are kept out of the index and load_skill  [project skill file · .claude/skills/release-notes/SKILL.md]"
    ]);
    expect(set.composeInstructions("X")).toBe("X");
  });
});

describe("(e) load_skill re-reads directory trust for a project skill file", () => {
  it("after a reduced decision mid-session, the project entry throws a reduced-trust reason and the user entry returns its body", async () => {
    const box = sandbox("dx1-e-");
    trusted(box);
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    skill(path.join(box.omegaHome, "skills"), "commit-style", md("commit-style", "Write commit messages in the house style.", "Subject under 60 characters."));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => entry.name)).toEqual(["commit-style", "release-notes"]);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env: box.env });
    const tool = set.tools[0]!;
    expect(() => tool.execute({ name: "release-notes" }, {} as never)).toThrow(
      "The skill file \"release-notes\" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld."
    );
    expect(((await tool.execute({ name: "commit-style" }, {} as never)) as { text: string }).text).toContain("Subject under 60 characters.");
  });
});

describe("(f) a skill file grants nothing", () => {
  it("permission keys are ignored and reported; the tools are exactly load_skill with the built-in identity", async () => {
    const box = sandbox("dx1-f-");
    trusted(box);
    skill(path.join(box.project, ".claude", "skills"), "release-notes", md("release-notes", "Draft release notes from merged changes.", "BODY", "allowed-tools: Bash(*)\ntools: shell\npermissions: all\n"));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries[0]?.ignoredKeys).toEqual(["allowed-tools", "permissions", "tools"]);
    expect(learnedSkillRows(set)[1]).toBe("  • release-notes — Draft release notes from merged changes.  [project skill file · .claude/skills/release-notes/SKILL.md · ignored keys: allowed-tools, permissions, tools]");
    expect(set.tools.map((tool) => tool.name)).toEqual([LOAD_SKILL_TOOL_NAME]);
    const annotations = set.tools[0]!.annotations!;
    expect(annotations).toEqual(createLoadSkillTool(set.entries).annotations);
    expect(annotations).toMatchObject({ readOnly: true, destructive: false, openWorld: false, risk: "low", provenance: { kind: "local", source: "@omega/cli/chat/learned-skills-loader" } });
    expect(annotations).not.toHaveProperty("approval");
    const result = (await set.tools[0]!.execute({ name: "release-notes" }, {} as never)) as { ignoredKeys: string[]; grants: string };
    expect(result.ignoredKeys).toEqual(["allowed-tools", "permissions", "tools"]);
    expect(result.grants).toBe(GRANTS);

    const registry = new ToolRegistry();
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo", tools: ["read_file"] };
    const run = await applyLearnedSkillsToRunSpec(agent, registry, { workspaceRoot: box.project, env: box.env, note: () => undefined });
    expect(run.tools).toEqual(["read_file", LOAD_SKILL_TOOL_NAME]);
    expect(registry.list().map((tool) => tool.name)).toEqual([LOAD_SKILL_TOOL_NAME]);
    expect(run.instructions).toContain("- release-notes (skill file · project .claude/skills)");
  });
});

describe("(g) precedence: user before project, stores before skill files", () => {
  it("the same name in a user and a project folder gives the user entry; the project one is shadowed", async () => {
    const box = sandbox("dx1-g-");
    trusted(box);
    skill(path.join(box.omegaHome, "skills"), "release-notes", md("release-notes", "The operator's release notes.", "USER BODY"));
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => [entry.name, entry.scope])).toEqual([["release-notes", "user"]]);
    expect(set.skipped).toEqual([{ name: "release-notes", kind: "skill file", scope: "project", source: ".claude/skills/release-notes/SKILL.md", reason: `shadowed by ${path.join(box.omegaHome, "skills", "release-notes", "SKILL.md")}` }]);
  });

  it("a SKILL.md named like a verified signed skill gives the signed entry", async () => {
    const box = sandbox("dx1-g2-");
    const env = { ...box.env, OMEGA_SKILL_SIGNING_KEY: "e".repeat(64) };
    trusted(box, env);
    const signed = admitAndSignSkill({ name: "release-notes", version: "1.0.0", description: "Signed release notes.", instructions: "SIGNED BODY" }, undefined, env);
    if (!signed.ok) throw new Error(signed.blockedReason);
    installSkill({ workspaceRoot: box.project, sessionId: "test", artifact: signed.artifact, env });
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(set.entries.map((entry) => [entry.name, entry.kind])).toEqual([["release-notes", "signed skill"]]);
    const skip = set.skipped.find((entry) => entry.kind === "skill file");
    expect(skip?.reason ?? "").toMatch(/^the name is already loaded from \.omega\/skills\.json \(pack /);
  });
});

describe("(h) skips with reasons, and no throw", () => {
  it("each invalid project SKILL.md is skipped with its reason; a dot-folder is ignored", async () => {
    const box = sandbox("dx1-h-");
    trusted(box);
    const dir = path.join(box.project, ".claude", "skills");
    const outside = path.join(box.root.root, "outside");
    mkdirSync(outside, { recursive: true });
    skill(dir, "ok-skill", md("ok-skill", "Fine.", "OK BODY"));
    skill(dir, "no-name", "---\ndescription: No name.\n---\nBODY\n");
    skill(dir, "bad-name", md("Bad Name", "Bad name.", "BODY"));
    skill(dir, "empty-description", "---\nname: empty-description\ndescription:\n---\nBODY\n");
    skill(dir, "long-description", md("long-description", "d".repeat(501), "BODY"));
    skill(dir, "empty-body", md("empty-body", "Empty body.", ""));
    skill(dir, "long-body", md("long-body", "Long body.", "b".repeat(16_001)));
    skill(dir, "big-file", md("big-file", "Big file.", "c".repeat(32_001)));
    skill(dir, "bad-utf8", Buffer.concat([Buffer.from("---\nname: bad-utf8\ndescription: Bad bytes.\n---\n"), Buffer.from([0xff, 0xfe, 0xfd])]));
    skill(dir, "no-front-matter", "Just a body.\n");
    writeFileSync(path.join(outside, "linked.md"), md("linked-file", "Linked.", "LINKED BODY"));
    mkdirSync(path.join(dir, "linked-file"), { recursive: true });
    symlinkSync(path.join(outside, "linked.md"), path.join(dir, "linked-file", "SKILL.md"));
    writeFileSync(path.join(outside, "hard.md"), md("hard-linked", "Hard linked.", "HARD BODY"));
    mkdirSync(path.join(dir, "hard-linked"), { recursive: true });
    linkSync(path.join(outside, "hard.md"), path.join(dir, "hard-linked", "SKILL.md"));
    skill(outside, "linked-folder", md("linked-folder", "Linked folder.", "FOLDER BODY"));
    symlinkSync(path.join(outside, "linked-folder"), path.join(dir, "linked-folder"));
    skill(dir, ".hidden", md("hidden", "Hidden.", "HIDDEN BODY"));
    mkdirSync(path.join(dir, "no-skill-md"), { recursive: true });

    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => entry.name)).toEqual(["ok-skill"]);
    expect(Object.fromEntries(set.skipped.map((skip) => [skip.name, skip.reason]))).toEqual({
      "bad-name": "name must be 1-64 of a-z, 0-9, '_' or '-'",
      "bad-utf8": "not valid UTF-8 text",
      "big-file": "larger than 32000 bytes",
      "empty-body": "instructions are empty",
      "empty-description": "description must be 1-500 characters",
      "hard-linked": "not a regular, singly-linked file",
      "linked-file": "not a regular, singly-linked file",
      "linked-folder": "the skill folder is a link; links are not followed",
      "long-body": "instructions exceed 16000 characters",
      "long-description": "description must be 1-500 characters",
      "no-front-matter": "SKILL.md must start with a --- front matter block",
      "no-name": "name must be 1-64 of a-z, 0-9, '_' or '-'"
    });
    expect(set.skipped.every((skip) => skip.kind === "skill file" && skip.source === `.claude/skills/${skip.name}/SKILL.md`)).toBe(true);
    expect(set.composeInstructions("")).not.toContain("hidden");
  });

  it("a project .claude that links outside the workspace is not read", async () => {
    const box = sandbox("dx1-h2-");
    trusted(box);
    const outside = path.join(box.root.root, "elsewhere");
    skill(path.join(outside, "skills"), "escaped", md("escaped", "Escaped.", "ESCAPED BODY"));
    symlinkSync(outside, path.join(box.project, ".claude"));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries).toEqual([]);
    expect(set.skipped).toEqual([{ name: ".claude/skills", kind: "skill file", scope: "project", source: ".claude/skills", reason: "the folder resolves outside this workspace (through a link), so it is not read" }]);
  });

  it("a user root inside the workspace counts as project scope and follows directory trust", async () => {
    const box = sandbox("dx1-h3-");
    const config = path.join(box.project, ".claude-config");
    const env = { ...box.env, CLAUDE_CONFIG_DIR: config };
    skill(path.join(config, "skills"), "inside", md("inside", "Inside the repository.", "INSIDE BODY"));
    trusted(box, env);
    // `undecided` names the load before the reduced decision; the folder holds a trusted decision then.
    const undecided = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(undecided.entries.map((entry) => [entry.name, entry.scope])).toEqual([["inside", "project"]]);
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "reduced", sessionId: "test", env });
    const reduced = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(reduced.entries).toEqual([]);
    expect(reduced.withheld).toBe(BASE_TRUST_WITHHELD);
  });

  it("a relative CLAUDE_CONFIG_DIR is skipped with a reason", async () => {
    const box = sandbox("dx1-h4-", { CLAUDE_CONFIG_DIR: "relative/claude" });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries).toEqual([]);
    expect(set.skipped).toEqual([{ name: "CLAUDE_CONFIG_DIR", kind: "skill file", scope: "user", source: "CLAUDE_CONFIG_DIR=relative/claude", reason: "CLAUDE_CONFIG_DIR is not an absolute path, so its skills folder is not read" }]);
  });

  it("the 33rd skill is skipped with the skill cap", async () => {
    const box = sandbox("dx1-h5-");
    for (let i = 0; i < 33; i += 1) {
      const name = `s${String(i).padStart(2, "0")}`;
      skill(path.join(box.omegaHome, "skills"), name, md(name, `Skill ${i}.`, `BODY ${i}`));
    }
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries).toHaveLength(32);
    expect(set.skipped.map((skip) => [skip.name, skip.reason])).toEqual([["s32", "more than 32 skills"]]);
  });

  it("a skill past 64000 instruction characters in total is skipped with the total cap", async () => {
    const box = sandbox("dx1-h6-");
    for (let i = 0; i < 5; i += 1) skill(path.join(box.omegaHome, "skills"), `t${i}`, md(`t${i}`, `Total ${i}.`, String(i).repeat(15_000)));
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries.map((entry) => entry.name)).toEqual(["t0", "t1", "t2", "t3"]);
    expect(set.skipped.map((skip) => [skip.name, skip.reason])).toEqual([["t4", "skills exceed 64000 instruction characters in total"]]);
  });

  it("a folder with more than 256 entries is skipped whole with the entry cap", async () => {
    const box = sandbox("dx1-h7-");
    const dir = path.join(box.omegaHome, "skills");
    skill(dir, "a-valid", md("a-valid", "Valid.", "VALID BODY"));
    for (let i = 0; i < 256; i += 1) mkdirSync(path.join(dir, `empty-${i}`), { recursive: true });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(set.entries).toEqual([]);
    expect(set.skipped).toEqual([{ name: dir, kind: "skill file", scope: "user", source: dir, reason: "the folder has more than 256 entries, so none of its skills is read" }]);
  });
});

describe("(i) off, a refusing tool policy, benchmark isolation and --durable load none in either scope", () => {
  async function seeded(prefix: string): Promise<Sandbox> {
    const box = sandbox(prefix);
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    skill(path.join(box.omegaHome, "skills"), "commit-style", md("commit-style", "Write commit messages in the house style.", "Subject under 60 characters."));
    return box;
  }

  it("--no-learned-skills loads no skill file (BASE-parity guard)", async () => {
    const box = await seeded("dx1-i1-");
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, off: true });
    expect(set.entries).toEqual([]);
    expect(set.tools).toEqual([]);
    expect(set.withheld).toBe("--no-learned-skills is set, so no stored skill or runbook is loaded");
  });

  it("a tool policy that refuses load_skill loads no skill file", async () => {
    const box = await seeded("dx1-i2-");
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, admitTool: () => false });
    expect(set.entries).toEqual([]);
    expect(set.withheld).toBe(`this session's tool policy does not allow ${LOAD_SKILL_TOOL_NAME}`);
  });

  it("benchmark hard isolation without an admitTool (the line-mode and omega run call shape) loads no skill file", async () => {
    const box = await seeded("dx1-i3-");
    trusted(box);
    const env = { ...box.env, OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["read_file"]) };
    const chat = await loadLearnedSkillSet({ workspaceRoot: box.project, env });
    expect(chat.entries).toEqual([]);
    expect(chat.withheld).toBe(`this session's tool policy does not allow ${LOAD_SKILL_TOOL_NAME}`);
    const registry = new ToolRegistry();
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    const { lines, note } = collect();
    expect(await applyLearnedSkillsToRunSpec(agent, registry, { workspaceRoot: box.project, env, note })).toBe(agent);
    expect(registry.list()).toEqual([]);
    expect(lines).toEqual([]);
    const allowed = await loadLearnedSkillSet({ workspaceRoot: box.project, env: { ...env, OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify([LOAD_SKILL_TOOL_NAME]) } });
    expect(allowed.entries.map((entry) => entry.name)).toEqual(["commit-style", "release-notes"]);
  });

  it("omega run --durable loads no skill file and says why", async () => {
    const box = await seeded("dx1-i4-");
    trusted(box);
    const registry = new ToolRegistry();
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    const { lines, note } = collect();
    expect(await applyLearnedSkillsToRunSpec(agent, registry, { workspaceRoot: box.project, env: box.env, durable: true, note })).toBe(agent);
    expect(registry.list()).toEqual([]);
    expect(lines).toEqual(["Stored skills: none loaded (2 admitted). a --durable run is stored, and omega worker, which runs a queued, paused or recovered run in another process, does not load them.\n"]);
  });
});

describe("(j) with no skill folder anywhere, output matches BASE (BASE-parity guard)", () => {
  it("an empty ~/.claude/skills and a .omega/skills holding only JSON change nothing", async () => {
    const box = sandbox("dx1-j-");
    trusted(box);
    mkdirSync(path.join(box.home, ".claude", "skills"), { recursive: true });
    mkdirSync(path.join(box.omegaHome, "skills"), { recursive: true });
    mkdirSync(path.join(box.project, ".omega", "skills"), { recursive: true });
    writeFileSync(path.join(box.project, ".omega", "skills", "notes.json"), "{}");
    const { lines, note } = collect();
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env, note });
    expect(lines).toEqual([]);
    expect(set.entries).toEqual([]);
    expect(set.skipped).toEqual([]);
    expect(set.tools).toEqual([]);
    expect(set.stored).toBe(false);
    expect(set.withheld).toBeUndefined();
    expect(set.composeInstructions("X")).toBe("X");
    expect(learnedSkillRows(set)).toEqual([]);
    expect(learnedSkillsNote(set)).toBe("Stored skills: none loaded.");
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    const run = collect();
    expect(await applyLearnedSkillsToRunSpec(agent, new ToolRegistry(), { workspaceRoot: box.project, env: box.env, note: run.note })).toBe(agent);
    expect(run.lines).toEqual([]);
    const inventory = discoverSkillFileInventory(box.project, { env: box.env });
    expect(inventory.roots).toEqual([{ path: ".omega/skills", exists: true }]);
    expect(inventory.counts).toEqual({ files: 1, accepted: 0, blocked: 0, invalid: 1, disabled: 0 });
    expect(inventory.notes).toEqual([{ level: "warn", path: ".omega/skills/notes.json", message: "not an omega-skill-artifact/v0 JSON document" }]);
  });
});

describe("(k) /skills inventory and status lines for skill files", () => {
  it("lists .claude/skills SKILL.md only (no stray JSON), and renders skill-md rows as guidance", () => {
    const box = sandbox("dx1-k-");
    skill(path.join(box.project, ".claude", "skills"), "release-notes", RELEASE_NOTES);
    writeFileSync(path.join(box.project, ".claude", "skills", "package.json"), "{}");
    writeFileSync(path.join(box.project, ".claude", "skills", "release-notes", "package.json"), "{}");
    skill(path.join(box.project, ".omega", "skills"), "triage", "---\nname: triage\ndescription: Triage new issues by label.\n---\nBODY\n");
    const inventory = discoverSkillFileInventory(box.project, { env: box.env });
    expect(inventory.roots).toEqual([{ path: ".omega/skills", exists: true }, { path: ".claude/skills", exists: true }]);
    expect(inventory.rows.map((row) => [row.path, row.source, row.verification.blockedReason, row.activationPlan.unsupportedReason])).toEqual([
      [".omega/skills/triage/SKILL.md", "skill-md", SKILL_MD_REASON, SKILL_MD_REASON],
      [".claude/skills/release-notes/SKILL.md", "skill-md", SKILL_MD_REASON, SKILL_MD_REASON]
    ]);
    expect(inventory.counts.invalid).toBe(0);
    const text = formatSkillsStatus({
      json: false, learningEnabled: false, rsiEnabled: false, forgeEnabled: false, flagshipOrgans: false,
      subagents: [], toolSearchEnabled: false, whyAvailable: false, inventory
    });
    expect(text).toContain("0 verified, 0 blocked, 0 invalid, 2 skill file(s)");
    expect(text).toContain("    .claude/skills/release-notes/SKILL.md  skill file (guidance only; load state in the Skill files list)");
    expect(text).toContain("    .omega/skills/triage/SKILL.md  skill file (guidance only; load state in the Skill files list)");
    expect(text).not.toContain("blocked: ");
  });
});
