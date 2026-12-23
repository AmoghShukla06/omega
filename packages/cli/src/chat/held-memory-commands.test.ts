/** The memory commands and tools of a chat whose memory file cannot be used: they say why, show nothing from the file, and the chat goes on. */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  call,
  freshChatRoot,
  startScriptedModel,
  type ChatForgeSandboxRoot,
  type ScriptedModel,
} from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiMessage } from "./tui/types.js";
const FACT = "The deploy region is eu-west-3.";
const QUESTION = "What comes after the commands?";
const HELD = "memory file is held until the folder is trusted";
const HOW = "omega permissions trust-directory trusted";
const DAMAGED = "not a valid sealed envelope";
type State = "held" | "held-tracked" | "read-only" | "damaged";
const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});
interface Project {
  readonly root: ChatForgeSandboxRoot;
  readonly model: ScriptedModel;
  readonly file: string;
  readonly plain: string;
  readonly env: NodeJS.ProcessEnv;
  readonly requests: string[];
  trust(): void;
}
async function project(state: State, tool?: ReturnType<typeof call>): Promise<Project> {
  const root = freshChatRoot("omega-held-memory-");
  disposers.push(root.dispose);
  const requests: string[] = [];
  const model = await startScriptedModel((request) => {
    requests.push(JSON.stringify(request));
    return tool !== undefined &&
      request.lastUser.includes(QUESTION) &&
      request.callsSinceUser.length === 0
      ? tool
      : { text: "done" };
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
  if (state === "damaged") writeFileSync(file, readFileSync(file, "utf8").slice(0, -20));
  if (state === "held-tracked" || state === "read-only")
    execFileSync("git", ["-C", root.project, "add", "-f", ".omega/chat-memory.json"], {
      stdio: "ignore",
    });
  const env = { ...process.env, ...root.env };
  const trust = (): void => {
    recordDirectoryTrustDecision({
      workspaceRoot: root.project,
      decision: "trusted",
      sessionId: "test",
      env,
    });
  };
  if (state === "read-only" || state === "damaged") trust();
  return { root, model, file, plain: readFileSync(file, "utf8"), env, requests, trust };
}
/** One line-mode chat. `said[n]` is what the chat wrote between reading `input[n]` and reading the next line. */
async function lineChat(
  chat: Project,
  input: readonly string[],
  args: readonly string[] = [],
  between?: (line: string) => void,
  stdinIsTty = true,
): Promise<{ readonly code: number; readonly all: string; readonly said: string[] }> {
  const pieces: string[] = [""];
  const show = (text: string | Uint8Array): boolean => {
    pieces[pieces.length - 1] += String(text);
    return true;
  };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(show);
  try {
    const code = await chatCommand(
      ["--backend", "gateway", "--project", "project", "--no-tui", "--no-onboarding", ...args],
      {
        stdout: { write: show },
        stdin: (async function* () {
          for (const line of [...input, "/exit"]) {
            between?.(line);
            pieces.push("");
            yield line;
          }
        })(),
        isTty: true,
        stdinIsTty,
        readControlLine: async () => "",
        workspace: chat.root.project,
        env: { ...chat.env, ...chat.model.env, CI: "" },
      },
    );
    return { code, all: pieces.join(""), said: pieces.slice(1) };
  } finally {
    spy.mockRestore();
  }
}
/** Every command that opens the memory file. */
const COMMANDS = [
  "/memory",
  "/memories",
  "/memory search deploy",
  "/memory ops some-id",
  "/memory conflicts",
  "/memory conflict policy",
  "/recall deploy",
  "/remember The build runs at noon.",
  "/forget deploy",
  "/forget deploy --yes",
  "/learned",
  "/audit some-id",
  "/rollback some-id",
  "/dream --dry-run",
  "/dream",
  "/dream rollback some-id",
];
const WRITING = ["/remember The build runs at noon.", "/dream", "/dream rollback some-id"];
const files = (chat: Project): string[] => readdirSync(path.dirname(chat.file)).sort();
describe("line mode", () => {
  for (const state of ["held", "held-tracked", "damaged"] as const)
    for (const json of [false, true])
      it(`${state}${json ? " with --json" : ""}: every memory command says why, and the chat goes on`, async () => {
        const chat = await project(state);
        const lines = COMMANDS.map((line) => (json ? `${line} --json` : line));
        const { code, all, said } = await lineChat(chat, [...lines, QUESTION]);
        for (const [index, line] of lines.entries()) {
          const text = said[index]!;
          // A rollback looks for the dream first; there is none.
          const reason = line.startsWith("/dream rollback") ? "was not found" : DAMAGED;
          expect(text, line).toContain(state === "damaged" ? reason : HELD);
          if (state !== "damaged") {
            expect(text, line).toContain(HOW);
            expect(text, line).not.toContain(DAMAGED);
          }
          if (json) {
            const answer = JSON.parse(
              text.split("\n").find((part) => part.startsWith("{")) ?? "{}",
            );
            if (state === "damaged")
              expect(answer.commandError?.reason, line).not.toBe("memory-held");
            else
              expect(answer, line).toMatchObject({
                commandError: { token: line.split(" ")[0], reason: "memory-held" },
              });
          }
        }
        expect(all).not.toContain(FACT);
        expect(chat.requests.some((text) => text.includes(QUESTION))).toBe(true);
        expect(chat.requests.join("")).not.toContain(FACT);
        expect(code).toBe(0);
        expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
        expect(files(chat).filter((name) => name.includes("dream"))).toEqual([]);
      }, 180_000);
  it("read-only: the commands that read show the memory, the ones that write say that it is only read", async () => {
    const chat = await project("read-only");
    const { code, said } = await lineChat(chat, [...COMMANDS, QUESTION]);
    const answer = (line: string): string => said[COMMANDS.indexOf(line)]!;
    for (const line of ["/memory", "/memories", "/recall deploy", "/forget deploy"])
      expect(answer(line), line).toContain(FACT);
    for (const line of [...WRITING, "/forget deploy --yes"])
      expect(answer(line), line).toContain("read-only here");
    expect(chat.requests.some((text) => text.includes(QUESTION))).toBe(true);
    expect(code).toBe(0);
    expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
  }, 180_000);
  for (const state of ["held", "damaged"] as const) {
    const why = state === "held" ? HELD : DAMAGED;
    it(`one shot: a memory command as the prompt says why and ends with exit 1 (${state})`, async () => {
      const chat = await project(state);
      for (const args of [
        ["/memory"],
        ["--json", "/memory"],
        ["/forget deploy --yes"],
        ["/dream"],
      ]) {
        const { code, all } = await lineChat(chat, [], args);
        expect(all, args.join(" ")).toContain(why);
        expect(all, args.join(" ")).not.toContain(FACT);
        expect(code, args.join(" ")).toBe(1);
      }
      expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
    }, 120_000);
    it(`piped input: the lines after such a command run, and the chat ends with exit 1 (${state})`, async () => {
      const chat = await project(state);
      const { code, said } = await lineChat(chat, ["/memory", QUESTION], [], undefined, false);
      expect(said[0]).toContain(why);
      expect(said[0]).not.toContain(FACT);
      expect(chat.requests.some((text) => text.includes(QUESTION))).toBe(true);
      expect(code).toBe(1);
    }, 120_000);
  }
  it("on a memory file that is fine only a command that failed ends a one shot with exit 1", async () => {
    const chat = await project("held");
    chat.trust();
    for (const [line, code, text] of [
      ["/memory", 0, FACT],
      ["/audit nope", 0, "nope"],
      ["/remember The build runs at noon.", 0, "noon"],
      ["/dream rollback nope", 1, "was not found"],
    ] as const) {
      expect(await lineChat(chat, [], [line]), line).toMatchObject({
        code,
        all: expect.stringContaining(text),
      });
      expect((await lineChat(chat, [line], [], undefined, false)).code, `${line}, piped`).toBe(
        code,
      );
    }
  }, 120_000);
  it("trusted in another terminal: the chat says to start it again, and never that the file is damaged", async () => {
    for (const state of ["held", "held-tracked"] as const) {
      const chat = await project(state);
      let read = 0;
      const { code, said } = await lineChat(chat, ["/memory", "/memory"], [], () => {
        read += 1;
        if (read === 2) chat.trust();
      });
      expect(said[0]).toContain(HELD);
      expect(said[1]).toContain(state === "held" ? "Start the chat again" : "From the next start");
      expect(said[1]).not.toContain(DAMAGED);
      expect(code).toBe(0);
    }
  }, 120_000);
  it("trusted with /trust: the commands show the memory from then on", async () => {
    const chat = await project("held");
    const { code, said } = await lineChat(chat, ["/memory", "/trust", "trust", "/memory"]);
    expect(said[0]).toContain(HELD);
    expect(said[3]).toContain(FACT);
    expect(code).toBe(0);
  }, 120_000);
});
describe("the model's memory tools", () => {
  for (const state of ["held", "damaged"] as const)
    for (const [name, input] of [
      ["remember", { fact: "The build runs at noon." }],
      ["recall", { query: "deploy region" }],
      ["forget", { query: "deploy region" }],
    ] as const)
      it(`${name} in a ${state} chat gives the reason`, async () => {
        const chat = await project(state, call(name, input));
        const { code } = await lineChat(chat, [QUESTION]);
        const result = chat.model.log.flatMap((entry) => entry.request.toolResultTexts).join("\n");
        expect(result).toContain(state === "held" ? HELD : DAMAGED);
        if (state === "held") expect(result).not.toContain(DAMAGED);
        expect(result).not.toContain('"ok":true');
        expect(chat.requests.join("")).not.toContain(FACT);
        expect(code).toBe(0);
        expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
      }, 120_000);
});
describe("the full screen", () => {
  for (const state of ["held", "damaged"] as const)
    it(`${state}: every memory command says why`, async () => {
      const chat = await project(state);
      const messages: TuiMessage[] = [];
      const controller = createLiveTuiController({
        io: { workspace: chat.root.project, env: { ...chat.env, ...chat.model.env } },
        args: ["--backend", "gateway", "--no-society-auto", "--project", "project"],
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
      const why = state === "held" ? HELD : DAMAGED;
      expect(await controller.inspectProjectMemory!()).toContain(why);
      expect(await controller.searchProjectMemory!("deploy")).toContain(why);
      expect((await controller.rememberUserFact!("The build runs at noon.")).reason).toContain(why);
      await expect(controller.previewForgetUserFact!("deploy")).rejects.toThrow(why);
      await expect(controller.forgetUserFact!("deploy")).rejects.toThrow(why);
      for (const line of ["/memory conflicts", "/learned", "/audit x", "/dream"]) {
        const before = messages.length;
        controller.dispatchSlash!(line);
        await vi.waitFor(
          () =>
            expect(
              messages
                .slice(before)
                .map((message) => message.text)
                .join("\n"),
              line,
            ).toContain(why),
          20_000,
        );
      }
      expect(messages.map((message) => message.text).join("\n")).not.toContain(FACT);
      expect(readFileSync(chat.file, "utf8")).toBe(chat.plain);
    }, 180_000);
});
