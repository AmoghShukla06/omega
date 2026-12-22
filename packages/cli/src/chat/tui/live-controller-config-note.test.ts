// What a project's chat config asked for and did not get is said in the full-screen chat, as line mode says it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

let root: string | undefined;
let controller: ChatTuiController | undefined;

afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  root = undefined;
});

async function start(
  project: Record<string, unknown>,
  provider?: ModelProvider,
  args: readonly string[] = [],
): Promise<string[]> {
  root = mkdtempSync(path.join(tmpdir(), "omega-config-note-"));
  const workspace = path.join(root, "project");
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(project));
  const messages: TuiMessage[] = [];
  controller = createLiveTuiController({
    io: {
      memory: new InMemoryMemoryStore(),
      workspace,
      env: { HOME: root, OMEGA_HOME: path.join(root, "home") },
      ...(provider !== undefined ? { provider } : {}),
    },
    args: ["--no-society-auto", ...args],
    workspaceRoot: workspace,
  });
  const events: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message),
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
  await controller.start(events);
  return messages.filter(({ role }) => role === "system").map(({ text }) => text);
}

const fixture: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  async generate() {
    return { content: "ok" };
  },
};

describe("the full-screen chat's launch notes about the project's chat config", () => {
  it("names the run settings an untrusted directory withholds, once", async () => {
    const system = await start({ maxRetries: 1_000_000, verifyMode: "off" }, fixture);
    expect(system.filter((text) => text.includes("maxRetries, verifyMode not used"))).toHaveLength(
      1,
    );
  }, 45_000);

  it("says that the project chose the offline echo backend", async () => {
    // The launcher adds the saved backend to the arguments before it makes the controller (tui/entry.tsx).
    const system = await start({ backend: "echo", model: "gpt-5-mini" }, undefined, [
      "--backend",
      "echo",
    ]);
    expect(system.filter((text) => text.includes("chose the offline echo backend"))).toHaveLength(
      1,
    );
  }, 45_000);

  it("says nothing for a project file that asks for nothing special", async () => {
    const system = await start({ maxRetries: 2 }, fixture);
    expect(system.join("\n")).not.toContain("Project chat config");
  }, 45_000);
});
