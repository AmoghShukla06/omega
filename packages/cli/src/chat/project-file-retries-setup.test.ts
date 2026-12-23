import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OmegaConnectStore } from "../connect/store.js";
import { setupCommand } from "../setup-command.js";
import { loadChatConfig } from "./config.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createSetupSlashCommand } from "./setup-surface.js";
import { runChatSetupWizard } from "./setup-wizard.js";
let root: string;
let workspace: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-setup-retries-"));
  workspace = path.join(root, "project");
  env = { OMEGA_HOME: path.join(root, "home") };
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const file = () => path.join(workspace, ".omega", "chat.config.json");
const saved = () => JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
function save(maxRetries: number | undefined, userRetries?: number) {
  writeFileSync(file(), JSON.stringify({ backend: "echo", model: "echo", maxRetries }));
  writeFileSync(
    path.join(env["OMEGA_HOME"]!, "config.json"),
    JSON.stringify({ maxRetries: userRetries }),
  );
}
async function setup(answers: Record<string, unknown>, ...flags: string[]) {
  let text = "";
  const code = await setupCommand(
    ["--headless", "--answers", JSON.stringify(answers), ...flags, "--yes"],
    {
      stdout: { write: (chunk: string) => ((text += chunk), true) },
      env,
      store: new OmegaConnectStore({ dir: env["OMEGA_HOME"]! }),
      workspaceRoot: workspace,
      isTty: false,
    },
  );
  return { code, text };
}
/** `/setup` as a chat runs it: the config is the one the launch loaded, and 3 is the chat's own default. */
async function slash(line: string) {
  let text = "";
  const command = createSetupSlashCommand({
    ...chat(),
    json: true,
    cfgArgs: ["--backend", "echo"],
    getModel: () => "echo",
    isPlain: () => true,
    mcpNotes: [],
    mcpToolCount: 0,
    io: { stdout: { write: (chunk: string) => ((text += chunk), true) }, env },
    sandboxReadFile: async () => {
      throw new Error("protected path");
    },
  } as unknown as Parameters<typeof createSetupSlashCommand>[0]);
  await command.run(line, undefined);
  return text;
}
const chat = () => ({
  workspaceRoot: workspace,
  projectId: "project",
  config: loadChatConfig(workspace, env),
  maxRetries: 3,
  learningEnabled: true,
  preactionDeny: false,
  tokenBudget: undefined,
  costBudgetUsd: undefined,
  hasMcpServers: false,
});
const testCommand = { setup: { commands: { test: "npm test" } } };
describe("setup in a directory that is not trusted keeps the project file's maxRetries", () => {
  it.each([
    { directory: "undecided", project: 6, user: undefined },
    { directory: "undecided", project: 9, user: 5 },
    { directory: "reduced", project: 6, user: undefined },
  ])(
    "omega setup --apply: $directory, $project saved, the user's own $user",
    async ({ directory, project, user }) => {
      if (directory === "reduced")
        recordDirectoryTrustDecision({
          workspaceRoot: workspace,
          decision: "reduced",
          sessionId: "setup-retries",
          env,
        });
      save(project, user);
      const { code, text } = await setup(testCommand, "--apply");
      expect(code).toBe(0);
      expect(text).toContain("setup apply: wrote project config");
      expect(text).not.toMatch(/(add|change|remove)\s+maxRetries/u);
      expect(saved()).toMatchObject({ maxRetries: project, ...testCommand });
      // It is kept in the file and still not used: the user's own value applies until the directory is trusted.
      expect(loadChatConfig(workspace, env).maxRetries).toBe(user);
    },
  );
  it("an answer that sets maxRetries is written", async () => {
    save(6);
    await setup({ maxRetries: 8 }, "--apply");
    expect(saved()["maxRetries"]).toBe(8);
  });
  it("a file with no maxRetries still gets the user's own", async () => {
    save(undefined, 5);
    await setup(testCommand, "--apply");
    expect(saved()["maxRetries"]).toBe(5);
  });
  it("/setup plan, with and without answers, proposes no change to it", async () => {
    save(6);
    writeFileSync(path.join(workspace, "a.json"), JSON.stringify(testCommand));
    for (const line of ["/setup plan", "/setup plan --answers a.json"]) {
      const { setupPlan } = JSON.parse(await slash(`${line} --json`)) as {
        setupPlan: { diff: { path: string }[]; proposedConfig: { maxRetries: number } };
      };
      expect(setupPlan.proposedConfig.maxRetries).toBe(6);
      expect(setupPlan.diff.map((entry) => entry.path)).not.toContain("maxRetries");
    }
  });
  it("/setup apply keeps it", async () => {
    save(6);
    writeFileSync(path.join(workspace, "a.json"), JSON.stringify(testCommand));
    await slash("/setup apply --answers a.json --yes --json");
    expect(saved()).toMatchObject({ maxRetries: 6, ...testCommand });
  });
  it("the answer file /setup bootstrap writes holds it, so applying that file keeps it", async () => {
    save(6);
    await slash("/setup bootstrap --write --yes --json");
    await slash("/setup apply --answers .omega/setup.answers.json --yes --json");
    expect(saved()).toMatchObject({ maxRetries: 6, setup: { projectId: "project" } });
  });
  it("the wizard offers it, and a blank answer keeps it", async () => {
    save(6);
    let shown = "";
    const result = await runChatSetupWizard({
      ...chat(),
      env,
      backend: "echo",
      model: "echo",
      plain: true,
      write: (value) => (shown += value),
      answerSource: (async function* () {
        while (!shown.includes("Write this config (")) yield "";
        yield "yes";
      })(),
    });
    expect(shown).toContain("Max transient retries [6]");
    expect(result.wrote).toBe(true);
    expect(saved()["maxRetries"]).toBe(6);
  });
});
