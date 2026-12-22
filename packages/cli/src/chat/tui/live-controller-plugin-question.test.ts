import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  OMEGA_PLUGIN_MANIFEST_PROTOCOL,
  type ModelProvider,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pluginCommand } from "../../plugin-command.js";
import { readPluginRegistry } from "../../plugin-store.js";
import { tuiSlashQuestionOf } from "../slash-question-channel.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

let home: string;
let env: NodeJS.ProcessEnv;
let controller: ChatTuiController | undefined;
beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-live-plugin-question-"));
  env = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home };
  const plugin = path.join(home, "notes-plugin");
  mkdirSync(plugin);
  writeFileSync(path.join(plugin, "server.mjs"), "process.exit(1);\n");
  writeFileSync(
    path.join(plugin, "omega.plugin.json"),
    JSON.stringify({
      manifest: OMEGA_PLUGIN_MANIFEST_PROTOCOL,
      id: "acme.notes",
      name: "Notes",
      version: "1.0.0",
      description: "Keeps notes.",
      engines: { omega: "*" },
      contributes: {
        mcpServers: [
          { name: "notes", command: "node", args: ["${pluginRoot}/server.mjs"], confine: false },
        ],
      },
    }),
  );
  expect(await pluginCommand(["add", plugin, "--yes"], { env, stdout: () => undefined })).toBe(0);
});
afterEach(async () => {
  if (controller?.shutdown) await controller.shutdown();
  else controller?.stop();
  rmSync(home, { recursive: true, force: true });
}, 30_000);

const messages: string[] = [];
const handlers: TuiEventHandlers = {
  onMessage: (message) => {
    messages.push(message.text);
  },
  onStreamDelta: () => {},
  onStreamEnd: () => {},
  onTool: () => {},
  onThinking: () => {},
  onStatus: () => {},
  onApproval: () => {},
  onModelOptions: () => {},
  onSocietyTree: () => {},
  onExit: () => {},
};
function open(headless: boolean) {
  messages.length = 0;
  const provider: ModelProvider = {
    id: "synthetic",
    supports: ["text"],
    generate: async () => ({ content: "unused" }),
  };
  controller = createLiveTuiController({
    args: ["--model", "synthetic", "--no-society-auto"],
    workspaceRoot: home,
    headless,
    io: { env, provider, memory: new InMemoryMemoryStore(), workspace: home },
  });
  return { started: controller.start(handlers), questions: tuiSlashQuestionOf(controller)! };
}
const asked = (questions: { pending(): { prompt: string } | undefined }, text: string) =>
  vi.waitFor(() => expect(questions.pending()?.prompt ?? "").toContain(text), { timeout: 20_000 });

it("asks in the composer's place while the chat starts, and an empty answer is a no", async () => {
  const { started, questions } = open(false);
  await asked(questions, "acme.notes asks to run its server without limits.");
  expect(questions.pending()!.prompt).toContain("Start it without limits? [y/N]");
  expect(questions.answer("fix the login bug", questions.pending()!.id)).toBe(true);
  await asked(questions, "Answer y or n.");
  expect(
    readPluginRegistry(env).plugins[0]!.unconfined,
    "a message typed into the question answers nothing",
  ).toBeUndefined();
  expect(questions.answer("", questions.pending()!.id)).toBe(true);
  await started;
  expect(readPluginRegistry(env).plugins[0]!.unconfined).toMatchObject({ allowed: false });
  expect(messages.join("\n")).toContain("omega plugins enable acme.notes --unconfined");
}, 60_000);

it("records nothing on Esc, starts the chat, and leaves the server off", async () => {
  const { started, questions } = open(false);
  await asked(questions, "acme.notes asks to run its server without limits.");
  expect(questions.cancel(questions.pending()!.id)).toBe(true);
  await started;
  expect(readPluginRegistry(env).plugins[0]!.unconfined).toBeUndefined();
  expect(messages.join("\n")).toContain(
    "was not started, because acme.notes asks to run its server without limits.",
  );
}, 60_000);

it("is not asked with nobody at the chat", async () => {
  const { started, questions } = open(true);
  const seen = vi.fn();
  questions.onChange((question) => {
    if (question !== undefined) seen(question);
  });
  await started;
  expect(seen).not.toHaveBeenCalled();
  expect(readPluginRegistry(env).plugins[0]!.unconfined).toBeUndefined();
}, 60_000);
