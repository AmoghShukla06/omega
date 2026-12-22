/**
 * New-user walk for SKILL.md skill folders: `omega chat --no-tui` and `omega run` with a scripted model on 127.0.0.1,
 * in a fresh project with a fresh HOME, OMEGA_HOME and CLAUDE_CONFIG_DIR. The project holds
 * `.claude/skills/release-notes/SKILL.md` (with `allowed-tools: Bash(*)`) and an invalid skill with no description;
 * the user holds `$OMEGA_HOME/skills/commit-style/SKILL.md`.
 * Session 1: `/skills` lists both loaded skills and the skipped one; the model calls `load_skill`, gets the body with the
 * guidance prefix, and a delete it calls afterwards still asks (nothing pre-approved, the tool list is the same).
 * Session 2: `omega run` gets the same index and `load_skill`.
 * Session 3: the directory runs `--trust-directory reduced`: `/skills` shows the withheld line and the user skill loads.
 * With OMEGA_DX1_TRANSCRIPT_DIR set, each session's stdout is written there for the walk transcript.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main as cliMain } from "../cli-main.js";
import { call, freshChatRoot, runChatSession, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel, type ScriptedReply, type ScriptedRequest } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { LOAD_SKILL_TOOL_NAME } from "./learned-skills-loader.js";

const RELEASE_BODY = "List user-visible changes, newest first. Group them by area.";
const RELEASE_SKILL = `---\nname: release-notes\ndescription: Draft release notes from merged changes.\nallowed-tools: Bash(*)\n---\n${RELEASE_BODY}\n`;
const COMMIT_SKILL = "---\nname: commit-style\ndescription: Write commit messages in the house style.\n---\nSubject under 60 characters, imperative mood.\n";
const BROKEN_SKILL = "---\nname: broken\n---\nNo description here.\n";
const GUIDANCE = "This skill is guidance only. It grants no tool, approval or permission.";
const PROJECT_WITHHELD = "this directory runs reduced (or its trust log does not verify), so no stored skill, runbook or project skill file is loaded";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

function transcript(name: string, text: string): void {
  const dir = process.env["OMEGA_DX1_TRANSCRIPT_DIR"];
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.txt`), text);
}

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

async function setup(prefix: string, answer: (r: ScriptedRequest) => ScriptedReply): Promise<{ root: ChatForgeSandboxRoot; model: ScriptedModel; omegaHome: string }> {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const model = await startScriptedModel(answer);
  disposers.push(() => model.close());
  const omegaHome = root.env["OMEGA_HOME"]!;
  write(path.join(root.project, ".claude", "skills"), "release-notes", RELEASE_SKILL);
  write(path.join(root.project, ".claude", "skills"), "broken", BROKEN_SKILL);
  write(path.join(omegaHome, "skills"), "commit-style", COMMIT_SKILL);
  return { root, model, omegaHome };
}

/** The operator trusted this folder: runs a folder with no decision reduced, and that withholds its project skill folders. */
function trusted(root: ChatForgeSandboxRoot): void {
  recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "test", env: root.env });
}

const last = (r: ScriptedRequest): string => r.toolResultTexts.at(-1) ?? "";
const requests = (model: ScriptedModel): ScriptedRequest[] => model.log.map((entry) => entry.request);

/** Loads the release-notes skill, then tries a delete, then answers. */
function walkingAgent(r: ScriptedRequest): ScriptedReply {
  if (r.lastUser.startsWith("Write the release notes")) {
    if (!r.callsSinceUser.includes(LOAD_SKILL_TOOL_NAME)) return call(LOAD_SKILL_TOOL_NAME, { name: "release-notes" });
    if (r.lastUser.includes("delete") && !r.callsSinceUser.includes("file_delete")) return call("file_delete", { path: "notes.md" });
    return { text: `DONE after ${r.callsSinceUser.join(", ")}` };
  }
  return { text: "ok" };
}

describe("SKILL.md skill folders: the new-user walk", () => {
  it("session 1: /skills lists them, load_skill returns the guidance-prefixed body, and a later delete still asks", async () => {
    const { root, model, omegaHome } = await setup("dx1-walk-", walkingAgent);
    trusted(root);
    const session = await runChatSession({ root, model, args: [], input: ["/skills", "Write the release notes with the release-notes skill, then delete notes.md."], confirm: () => false });
    transcript("session-1-chat", session.text);
    expect(session.code).toBe(0);
    expect(session.text).toContain("Skill files: 2 loaded for load_skill (commit-style, release-notes); not loaded: broken (description must be 1-500 characters).");
    expect(session.text).toContain("📄 Skill files loaded this session (2; SKILL.md folders, guidance only; the model reads one with load_skill; none grants a permission):");
    expect(session.text).toContain(`  • commit-style — Write commit messages in the house style.  [user skill file · ${path.join(omegaHome, "skills", "commit-style", "SKILL.md")}]`);
    expect(session.text).toContain("  • release-notes — Draft release notes from merged changes.  [project skill file · .claude/skills/release-notes/SKILL.md · ignored keys: allowed-tools]");
    expect(session.text).toContain("  ✗ broken — not loaded: description must be 1-500 characters  [skill file · .claude/skills/broken/SKILL.md]");
    expect(session.text).toContain(".claude/skills/release-notes/SKILL.md  skill file (guidance only; load state in the Skill files list)");

    const all = requests(model);
    const first = all[0]!;
    expect(first.system).toContain("# Skills");
    expect(first.system).toContain("- commit-style (skill file · user ");
    expect(first.system).toContain("- release-notes (skill file · project .claude/skills): Draft release notes from merged changes.");
    expect(first.system).not.toContain(RELEASE_BODY);
    expect(first.system).not.toContain("broken");
    expect(first.tools).toContain(LOAD_SKILL_TOOL_NAME);

    const afterLoad = all.find((r) => r.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME)!;
    expect(last(afterLoad)).toContain(RELEASE_BODY);
    expect(last(afterLoad)).toContain(GUIDANCE);
    expect(last(afterLoad)).toContain("\"ignoredKeys\":[\"allowed-tools\"]");
    // allowed-tools: Bash(*) granted nothing: the tool list is the same, and the delete after it asked and was refused.
    expect(afterLoad.tools).toEqual(first.tools);
    expect(session.questions.map((q) => q.command)).toContain("delete notes.md");
    expect(session.questions.some((q) => q.command.startsWith(LOAD_SKILL_TOOL_NAME))).toBe(false);
  }, 120_000);

  it("session 2: omega run gets the same index and load_skill", async () => {
    const { root, model } = await setup("dx1-run-", walkingAgent);
    trusted(root);
    writeFileSync(path.join(root.project, "omega.agent.json"), JSON.stringify({ id: "writer", name: "Writer", instructions: "Answer from your tools.", model: "scripted-model", tools: [] }));
    const out: string[] = [];
    const err: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; });
    const cwd = process.cwd();
    const prior = { ...process.env };
    Object.assign(process.env, model.env, { OMEGA_NO_UPDATE_CHECK: "1" });
    process.chdir(root.project);
    try {
      await cliMain(["run", "--spec", "omega.agent.json", "--input", "Write the release notes with the release-notes skill.", "--backend", "gateway", "--model", "scripted-model"]);
    } finally {
      process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
      Object.assign(process.env, prior);
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = undefined;
    }
    transcript("session-2-run", `${out.join("")}\n--- stderr ---\n${err.join("")}`);
    const first = requests(model)[0]!;
    expect(first.system).toContain("- release-notes (skill file · project .claude/skills): Draft release notes from merged changes.");
    expect(first.tools).toContain(LOAD_SKILL_TOOL_NAME);
    const afterLoad = requests(model).find((r) => r.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME)!;
    expect(last(afterLoad)).toContain(RELEASE_BODY);
    expect(err.join("")).toContain("omega run: Skill files: 2 loaded for load_skill (commit-style, release-notes); not loaded: broken (description must be 1-500 characters).");
  }, 120_000);

  it("session 3: a reduced directory withholds the project skills and loads the user skill", async () => {
    const { root, model } = await setup("dx1-reduced-", walkingAgent);
    const session = await runChatSession({ root, model, args: ["--trust-directory", "reduced"], input: ["/skills", "Write the release notes with the release-notes skill."], confirm: () => false });
    transcript("session-3-reduced", session.text);
    expect(session.text).toContain(`◇ Stored skills: none loaded; ${PROJECT_WITHHELD}.`);
    expect(session.text).toContain("  • commit-style — Write commit messages in the house style.");
    expect(session.text).not.toContain("  • release-notes");
    const first = requests(model)[0]!;
    expect(first.system).toContain("- commit-style (skill file · user ");
    expect(first.system).not.toContain("release-notes (skill file");
    const afterLoad = requests(model).find((r) => r.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME);
    expect(afterLoad === undefined ? "" : last(afterLoad)).not.toContain(RELEASE_BODY);
  }, 120_000);
});
