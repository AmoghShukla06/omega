/**
 * `load_skill` naming a project skill in a folder that runs reduced. The grade (S6): the call failed on the
 * input schema's `enum` ("Invalid input for load_skill: input.name must be one of …"), so neither the model nor the
 * user learned that directory trust withheld the skill or how to trust the folder. The rule: the tool's error names
 * directory trust and how to trust the folder (`/trust` in the full-screen chat, or
 * `omega permissions trust-directory trusted`), and carries neither the skill's text nor its description. A name that
 * matches nothing gets the "No stored skill is loaded under the name …" message, with the same trust line while project
 * skills are withheld. Line-mode chat (`omega chat --no-tui`) with a scripted model on 127.0.0.1; fresh HOME,
 * OMEGA_HOME and CLAUDE_CONFIG_DIR per case.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, freshChatRoot, runChatSession, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel, type ScriptedReply, type ScriptedRequest } from "./chat-forge-scripted.test-helper.js";
import { LOAD_SKILL_TOOL_NAME } from "./learned-skills-loader.js";

const PROJECT_NAME = "release-notes";
const PROJECT_DESCRIPTION = "Draft RN-DESC release notes from merged changes.";
const PROJECT_BODY = "RN-BODY: list user-visible changes, newest first.";
const USER_NAME = "commit-style";
const TRUST_COMMAND = "omega permissions trust-directory trusted";

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

function write(dir: string, folder: string, text: string): void {
  mkdirSync(path.join(dir, folder), { recursive: true });
  writeFileSync(path.join(dir, folder, "SKILL.md"), text);
}

/** Asks for `requested` once on the first user message, then answers. */
function loadingAgent(requested: string): (r: ScriptedRequest) => ScriptedReply {
  return (r) => {
    if (r.lastUser.startsWith("Use the skill") && !r.callsSinceUser.includes(LOAD_SKILL_TOOL_NAME)) return call(LOAD_SKILL_TOOL_NAME, { name: requested });
    return { text: "done" };
  };
}

async function reducedSession(prefix: string, requested: string): Promise<{ text: string; toolResult: string }> {
  const root: ChatForgeSandboxRoot = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const model: ScriptedModel = await startScriptedModel(loadingAgent(requested));
  disposers.push(() => model.close());
  write(path.join(root.project, ".claude", "skills"), PROJECT_NAME, `---\nname: ${PROJECT_NAME}\ndescription: ${PROJECT_DESCRIPTION}\n---\n${PROJECT_BODY}\n`);
  write(path.join(root.env["OMEGA_HOME"]!, "skills"), USER_NAME, `---\nname: ${USER_NAME}\ndescription: Write commit messages in the house style.\n---\nSubject under 60 characters.\n`);
  const session = await runChatSession({ root, model, args: ["--trust-directory", "reduced"], input: [`Use the skill ${requested} for the notes.`], confirm: () => false });
  expect(session.code).toBe(0);
  const afterLoad = model.log.map((entry) => entry.request).find((r) => r.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME);
  expect(afterLoad).toBeDefined();
  return { text: session.text, toolResult: afterLoad!.toolResultTexts.at(-1) ?? "" };
}

function expectTrustLine(text: string): void {
  expect(text).toContain("this directory runs reduced (or its trust log does not verify)");
  expect(text).toContain("/trust");
  expect(text).toContain(TRUST_COMMAND);
}

function expectNoSkillText(text: string): void {
  expect(text).not.toContain("RN-BODY");
  expect(text).not.toContain("RN-DESC");
  expect(text).not.toContain("must be one of");
}

describe("line-mode chat: load_skill in a reduced folder names directory trust", () => {
  it("a withheld project skill: the tool's error names directory trust and /trust, without the skill's text", async () => {
    const { text, toolResult } = await reducedSession("o85why-line-a-", PROJECT_NAME);
    expect(toolResult).toContain(`The skill file \\"${PROJECT_NAME}\\" comes from this project`);
    expect(toolResult).toContain("so its text is withheld");
    expectTrustLine(toolResult);
    expectNoSkillText(toolResult);
    expectNoSkillText(text);
  }, 120_000);

  it("a name that matches nothing: the no-stored-skill message with the trust line", async () => {
    const { text, toolResult } = await reducedSession("o85why-line-b-", "no-such-skill");
    expect(toolResult).toContain(`No stored skill is loaded under the name \\"no-such-skill\\". Loaded: ${USER_NAME}.`);
    expectTrustLine(toolResult);
    expectNoSkillText(toolResult);
    expectNoSkillText(text);
  }, 120_000);
});
