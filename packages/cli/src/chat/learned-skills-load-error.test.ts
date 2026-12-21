/**
 * `load_skill`'s refused-input error (S6). The registry's input validation reads the tool's `describeInputError`:
 * in a trusted folder, and in a reduced folder that holds back no project skill, the model reads the input schema's own
 * message; while a project skill is withheld, the withheld or no-stored-skill message with the trust line, kept within
 * the registry's 2000-character limit. No model call.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "@omega/core";
import { freshChatRoot } from "./chat-forge-scripted.test-helper.js";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "./directory-trust.js";
import { LOAD_SKILL_TRUST_HINT, loadLearnedSkillSet, type LearnedSkillSet } from "./learned-skills-loader.js";

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
});

function sandbox(prefix: string): { project: string; omegaHome: string; env: NodeJS.ProcessEnv } {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const env: NodeJS.ProcessEnv = { ...process.env, ...root.env };
  delete env["CLAUDE_CONFIG_DIR"];
  delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
  delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
  return { project: root.project, omegaHome: root.env["OMEGA_HOME"]!, env };
}

function skill(dir: string, name: string, body: string): void {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n${body}\n`);
}

/** The error the model reads for `load_skill` with `name`, from a registry that validates input as the chat's does. */
function refusedError(set: LearnedSkillSet, name: string): string | undefined {
  const registry = new ToolRegistry({ validateInput: true }).register(set.tools[0]!);
  return registry.validateExecution("load_skill", { name })?.error;
}

describe("load_skill: the error for a refused name", () => {
  it("a trusted folder: the input schema's own message", async () => {
    const box = sandbox("o85why-err-t-");
    skill(path.join(box.project, ".claude", "skills"), "release-notes", "RN-BODY");
    skill(path.join(box.omegaHome, "skills"), "commit-style", "CS-BODY");
    recordDirectoryTrustDecision({ workspaceRoot: box.project, decision: "trusted", sessionId: "test", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    expect(refusedError(set, "no-such-skill")).toBe("Invalid input for load_skill: input.name must be one of \"commit-style\", \"release-notes\". Fix the arguments and call the tool again.");
    expect(refusedError(set, "release-notes")).toBeUndefined();
  });

  it("a reduced folder with no project skill: the input schema's own message, without the trust line", async () => {
    const box = sandbox("o85why-err-r-");
    skill(path.join(box.omegaHome, "skills"), "commit-style", "CS-BODY");
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    const error = refusedError(set, "commit-styel");
    expect(error).toBe("Invalid input for load_skill: input.name must be one of \"commit-style\". Fix the arguments and call the tool again.");
    expect(error).not.toContain(LOAD_SKILL_TRUST_HINT);
  });

  it("a withheld project skill and a long list of visible names: the error stays within 2000 characters and keeps the trust line", async () => {
    const box = sandbox("o85why-err-l-");
    skill(path.join(box.project, ".claude", "skills"), "release-notes", "RN-BODY");
    for (let index = 0; index < 70; index += 1) skill(path.join(box.omegaHome, "skills"), `user-skill-with-a-long-name-${String(index).padStart(3, "0")}`, "BODY");
    holdDirectoryTrustForSession({ workspaceRoot: box.project, decision: "reduced", env: box.env });
    const set = await loadLearnedSkillSet({ workspaceRoot: box.project, env: box.env });
    const error = refusedError(set, "no-such-skill")!;
    expect(error.startsWith("No stored skill is loaded under the name \"no-such-skill\". Loaded: user-skill-with-a-long-name-000")).toBe(true);
    expect(error.length).toBeLessThanOrEqual(2000);
    expect(error.endsWith(LOAD_SKILL_TRUST_HINT)).toBe(true);
    expect(refusedError(set, "release-notes")).toBe(`The skill file "release-notes" comes from this project, and this directory runs reduced (or its trust log does not verify), so its text is withheld. ${LOAD_SKILL_TRUST_HINT}`);
  });
});
