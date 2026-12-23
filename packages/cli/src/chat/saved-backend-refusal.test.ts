/**
 * A saved backend that is gone (the provider was removed, or the project was opened on another machine): the refusal
 * says that the name was saved, in which file, and how to start anyway. The name itself is not repeated.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatOneShotStartupFailure,
  oneShotSetupRequiredRecord,
} from "../chat-command/startup.js";
import { chatUnknownBackendText } from "../chat-command/unknown-backend-refusal.js";
import { chatStartupFailureExitCode, resolveChatStartupRuntime } from "./startup-runtime.js";

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-saved-backend-"));
  project = path.join(root, "work", "project");
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  mkdirSync(path.join(root, ".omega"), { recursive: true });
  env = { OMEGA_HOME: path.join(root, ".omega"), HOME: root };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const saveProject = (config: Record<string, unknown>) =>
  writeFileSync(path.join(project, ".omega", "chat.config.json"), JSON.stringify(config));
const saveUser = (config: Record<string, unknown>) =>
  writeFileSync(path.join(root, ".omega", "config.json"), JSON.stringify(config));

async function refused(args: readonly string[]) {
  const session = chatUnknownBackendText(args, { env, workspace: project, isTty: false });
  const started = await resolveChatStartupRuntime(args, {
    env,
    workspace: project,
    isTty: false,
    oneShot: true,
  });
  if (started.ok) throw new Error("expected a refusal");
  expect(chatStartupFailureExitCode(started.context)).toBe(2);
  return {
    session,
    card: formatOneShotStartupFailure(started.context, started.actionable),
    record: oneShotSetupRequiredRecord(started.context).setupRequired,
  };
}

describe("a saved backend that no longer exists", () => {
  it.each([
    [
      "the project file",
      () => {
        saveProject({ backend: "holefx", model: "m" });
        saveUser({ backend: "goneuser" });
      },
      ".omega/chat.config.json",
    ],
    [
      "the user file, with a project file that names none",
      () => {
        saveProject({ model: "m" });
        saveUser({ chat: { backend: "goneuser" } });
      },
      "~/.omega/config.json",
    ],
  ])("%s is named, with the two ways on", async (_name, save, file) => {
    save();
    const { session, card, record } = await refused([]);
    expect(session).toContain(
      `it has no backend: the backend name saved in ${file} (not shown), so nothing was run.`,
    );
    expect(session).toContain(
      `Pass --backend <name> for this launch, or change "backend" in ${file}.`,
    );
    expect(card).toContain(`no backend: the backend name saved in ${file} (not shown)`);
    expect(card).toContain(`saved in  ${file}   (change "backend" there)`);
    expect(record).toMatchObject({ backend: `the backend name saved in ${file} (not shown)` });
    expect(`${session}${card}${JSON.stringify(record)}`).not.toMatch(/holefx|goneuser/);
  });

  it("a user file outside the home directory is named by its variable, never by its absolute path", async () => {
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, "config.json"), JSON.stringify({ backend: "goneuser" }));
    env = { OMEGA_HOME: elsewhere, HOME: path.join(root, "home") };
    const { session, card, record } = await refused([]);
    expect(card).toContain('saved in  $OMEGA_HOME/config.json   (change "backend" there)');
    expect(`${session}${card}${String(record["backend"])}`).not.toContain(root);
  });

  it("a name near a known backend is shown with the file", async () => {
    saveProject({ backend: "opneai" });
    const { session, card } = await refused([]);
    expect(session).toContain(
      'no backend "opneai" (the backend saved in .omega/chat.config.json), so nothing was run. Closest: openai.',
    );
    expect(card).toContain("saved in  .omega/chat.config.json");
  });

  it("a --backend that is unknown is not blamed on the file, saved or not", async () => {
    saveProject({ backend: "holefx" });
    const { session, card } = await refused(["--backend", "othergone"]);
    expect(session).toContain("the --backend name given (not shown)");
    expect(card).toContain("no backend: the backend name given (not shown)");
    expect(`${session}${card}`).not.toContain("chat.config.json");
  });
});
