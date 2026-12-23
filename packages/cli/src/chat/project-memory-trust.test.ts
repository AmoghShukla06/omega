/** The chat's own memory file, left in clear text by an earlier release: when a session reads it, encrypts it, and what it says. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  freshChatRoot,
  startScriptedModel,
  type ChatForgeSandboxRoot,
  type ScriptedModel,
} from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiMessage } from "./tui/types.js";

/** With `until` set, the upgrade of the chat's memory file starts only after it, and `waits` says whether a turn waits for that upgrade. */
const slowUpgrade = vi.hoisted(() => ({
  until: undefined as Promise<void> | undefined,
  waits: (): boolean => false,
}));
vi.mock("../user-data-migration.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../user-data-migration.js")>();
  /** `await` asks a subclass for its `then`, which a spy can see; it does not ask a plain promise. */
  class Upgrade extends Promise<void> {}
  return {
    ...original,
    upgradeChatMemoryFile: (
      ...args: Parameters<typeof original.upgradeChatMemoryFile>
    ): Promise<void> => {
      if (slowUpgrade.until === undefined) return original.upgradeChatMemoryFile(...args);
      const upgrade = Upgrade.resolve(
        slowUpgrade.until.then(() => original.upgradeChatMemoryFile(...args)),
      );
      const then = vi.spyOn(upgrade, "then");
      slowUpgrade.waits = () => then.mock.calls.length > 0;
      return upgrade;
    },
  };
});
const FACT = "The deploy region is eu-west-3.";
const QUESTION = "Which deploy region do we use?";
const disposers: (() => unknown)[] = [];
afterEach(async () => {
  slowUpgrade.until = undefined;
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

interface Project {
  readonly root: ChatForgeSandboxRoot;
  readonly model: ScriptedModel;
  readonly file: string;
  readonly plain: string;
  readonly env: NodeJS.ProcessEnv;
  trust(): void;
  /** Whether each request that asked the question carried the fact. */
  recalled(): boolean[];
}

async function project(tracked: boolean): Promise<Project> {
  const root = freshChatRoot("omega-chat-memory-");
  disposers.push(root.dispose);
  const requests: string[] = [];
  const model = await startScriptedModel((request) => {
    const text = JSON.stringify(request);
    if (text.includes(QUESTION)) requests.push(text);
    return { text: "done" };
  });
  disposers.push(() => model.close());
  const file = path.join(root.project, ".omega", "chat-memory.json");
  mkdirSync(path.dirname(file));
  await new FileMemoryStore(file, { encryption: false, readLog: false }).put({
    kind: "semantic",
    scope: "workspace",
    workspaceId: "project",
    content: FACT,
    importance: 0.9,
    tags: ["user-fact"],
  });
  if (tracked)
    execFileSync("git", ["-C", root.project, "add", "-f", ".omega/chat-memory.json"], {
      stdio: "ignore",
    });
  const env = { ...process.env, ...root.env };
  return {
    root,
    model,
    file,
    plain: readFileSync(file, "utf8"),
    env,
    trust: () => {
      recordDirectoryTrustDecision({
        workspaceRoot: root.project,
        decision: "trusted",
        sessionId: "test",
        env,
      });
    },
    recalled: () => requests.map((text) => text.includes(FACT)),
  };
}

/** One line-mode chat at a terminal. The trust card at the start gets Enter; the one `/trust` shows reads the next input. */
async function lineChat(chat: Project, input: string[], args: string[] = []): Promise<string> {
  let shown = "";
  const show = (text: string | Uint8Array): boolean => {
    shown += String(text);
    return true;
  };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(show);
  try {
    await chatCommand(["--backend", "gateway", "--no-tui", "--no-onboarding", ...args], {
      stdout: { write: show },
      stdin: (async function* () {
        yield* [...input, "/exit"];
      })(),
      isTty: true,
      readControlLine: async () => "",
      workspace: chat.root.project,
      env: { ...chat.env, ...chat.model.env, CI: "" },
    });
  } finally {
    spy.mockRestore();
  }
  return shown;
}

async function fullScreen(chat: Project): Promise<{
  readonly lines: () => string;
  readonly ask: () => Promise<void>;
  readonly applyTrust: () => void;
}> {
  const messages: TuiMessage[] = [];
  const controller = createLiveTuiController({
    io: { workspace: chat.root.project, env: { ...chat.env, ...chat.model.env } },
    args: ["--backend", "gateway", "--no-society-auto"],
    workspaceRoot: chat.root.project,
  });
  disposers.push(() => controller.shutdown?.());
  const nothing = (): void => undefined;
  await controller.start({
    onMessage: (message) => messages.push(message),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onExit: nothing,
  });
  return {
    lines: () => messages.map((message) => message.text).join("\n"),
    ask: async () => {
      const asked = chat.recalled().length;
      controller.submit(QUESTION);
      await vi.waitFor(() => expect(chat.recalled().length).toBeGreaterThan(asked), 30_000);
    },
    applyTrust: () => controller.applyDirectoryTrust?.(),
  };
}

describe("the chat's clear-text memory file", () => {
  it("tracked by git in a trusted folder: line mode reads it and leaves it as it is", async () => {
    const chat = await project(true);
    chat.trust();
    const said = await lineChat(chat, [QUESTION]);
    expect(chat.recalled()[0]).toBe(true);
    expect(said).toContain("Its memory is read, but nothing new is saved in it.");
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
  }, 120_000);

  it("named by a one-shot run in a folder that is not trusted: it is read and left as it is", async () => {
    const chat = await project(true);
    const said = await lineChat(
      chat,
      [],
      ["--project", "project", "--memory-store", chat.file, QUESTION],
    );
    expect(chat.recalled()[0]).toBe(true);
    expect(said).toContain("Its memory is read, but nothing new is saved in it.");
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
  }, 120_000);

  it("not tracked: line mode uses it from the /trust that trusts the folder", async () => {
    const chat = await project(false);
    const said = await lineChat(chat, [QUESTION, "/trust", "trust", QUESTION]);
    expect(said).toContain("Its memory is not used.");
    expect(said).toContain("Upgraded local memory store to encrypted");
    expect(chat.recalled()[0]).toBe(false);
    expect(chat.recalled().at(-1)).toBe(true);
    expect(isSealedMemoryFile(readFileSync(chat.file, "utf8"))).toBe(true);
  }, 120_000);

  it("tracked by git in a trusted folder: the full screen reads it and leaves it as it is", async () => {
    const chat = await project(true);
    chat.trust();
    const screen = await fullScreen(chat);
    expect(screen.lines()).toContain("Its memory is read, but nothing new is saved in it.");
    await screen.ask();
    expect(chat.recalled()[0]).toBe(true);
    await vi.waitFor(() => expect(screen.lines()).toMatch(/^done$/mu), 30_000);
    expect(screen.lines()).not.toContain("write failed");
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
  }, 120_000);

  it("not tracked: the full screen uses it from the answer that trusts the folder", async () => {
    const chat = await project(false);
    const screen = await fullScreen(chat);
    await screen.ask();
    expect(chat.recalled()[0]).toBe(false);
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
    chat.trust();
    screen.applyTrust();
    await vi.waitFor(() => expect(screen.lines()).toContain("Upgraded local memory store"), 30_000);
    await screen.ask();
    expect(chat.recalled().at(-1)).toBe(true);
    expect(isSealedMemoryFile(readFileSync(chat.file, "utf8"))).toBe(true);
  }, 120_000);

  it("not tracked: the first turn after the answer waits until the file is upgraded", async () => {
    const chat = await project(false);
    const screen = await fullScreen(chat);
    let upgradeNow = (): void => undefined;
    slowUpgrade.until = new Promise((resolve) => {
      upgradeNow = resolve;
    });
    chat.trust();
    screen.applyTrust();
    const answered = screen.ask();
    await vi.waitFor(
      () => expect(slowUpgrade.waits() || chat.recalled().length > 0).toBe(true),
      30_000,
    );
    expect(chat.recalled()).toEqual([]);
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
    upgradeNow();
    await answered;
    expect(chat.recalled()[0]).toBe(true);
  }, 120_000);
  it("tracked by git, trusted during the session: it is read from the next start", async () => {
    const chat = await project(true);
    const screen = await fullScreen(chat);
    chat.trust();
    screen.applyTrust();
    await vi.waitFor(
      () => expect(screen.lines()).toContain("from the next start on it is read"),
      30_000,
    );
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
  }, 120_000);
});
