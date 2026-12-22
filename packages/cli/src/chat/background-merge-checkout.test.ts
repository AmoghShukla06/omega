import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { gitWorkspace, LaneMergeProvider, writeFiles } from "./background-merge.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  await Promise.allSettled(controllers.splice(0).map((controller) => controller.shutdown?.()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ROWS = Array.from({ length: 2_000 }, (_, row) => `row-${row},value`).join("\n");

function newFilesLane(): LaneMergeProvider {
  const readRows = (checkout: string) => [
    { name: "file_read", arguments: { path: `${checkout}/data/rows.csv`, offset: 1_990 } },
  ];
  return new LaneMergeProvider({
    lane: (checkout) =>
      writeFiles(checkout, {
        "a.txt": "changed by the lane\n",
        "data/rows.csv": `${ROWS}\n`,
        "data/logo.bin": Uint8Array.from([0, 1, 2, 0, 255]),
      }),
    merge: readRows,
    other: readRows,
  });
}

function expectMergeTurnRead(provider: LaneMergeProvider): void {
  // The prompt names every new file and says where their content is.
  expect(provider.mergePrompt).toContain("?? data/rows.csv");
  expect(provider.mergePrompt).toContain("?? data/logo.bin");
  expect(provider.mergePrompt).toContain("+row-0,value");
  expect(provider.mergePrompt).toMatch(/This turn can read the files under that path/);
  expect(provider.results.filter((result) => result.turn === "merge").at(-1)?.text).toContain(
    "row-1995,value",
  );
  // The turn after it cannot: the grant ends with the merge turn.
  expect(provider.results.filter((result) => result.turn === "other").at(-1)?.text).toBeDefined();
  expect(provider.results.filter((result) => result.turn === "other").at(-1)?.text).not.toContain(
    "row-1995,value",
  );
}

describe("/merge-task: the merge turn reads the lane's new files from its checkout", () => {
  it("line chat", async () => {
    const workspace = gitWorkspace({ "a.txt": "base\n" });
    roots.push(workspace);
    const provider = newFilesLane();
    await chatCommand(["--model", "fixture", "--session", "merge-reads"], {
      stdout: { write: () => true },
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        for (const line of [
          "/background coder make the data files",
          "/tasks",
          "/merge-task bg-1",
          "read the rows again",
          "/exit",
        ])
          yield line;
      })(),
      confirm: async () => true,
    });
    expectMergeTurnRead(provider);
  }, 60_000);

  it("leaves the content of new files under protected paths out of the prompt, and says they are not merged", async () => {
    const workspace = gitWorkspace({ "a.txt": "base\n" });
    roots.push(workspace);
    const provider = new LaneMergeProvider({
      lane: (checkout) =>
        writeFiles(checkout, {
          ".env": "kept back one\n",
          ".env.example": "for everyone\n",
          ".ssh/id": "kept back two\n",
          "secrets/k.txt": "kept back three\n",
        }),
      merge: (checkout) => [
        { name: "file_read", arguments: { path: `${checkout}/secrets/k.txt` } },
        { name: "file_write", arguments: { path: ".env.example", content: "for everyone\n" } },
      ],
    });
    let output = "";
    await chatCommand(["--model", "fixture", "--session", "merge-protected"], {
      stdout: {
        write: (text) => {
          output += text;
          return true;
        },
      },
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        for (const line of [
          "/background coder add the files",
          "/tasks",
          "/merge-task bg-1",
          "/exit",
        ])
          yield line;
      })(),
      confirm: async () => true,
    });
    expect(provider.mergePrompt).toContain("?? secrets/k.txt");
    expect(provider.mergePrompt).toContain("+for everyone");
    expect(provider.mergePrompt).not.toContain("kept back");
    expect(provider.results.at(-1)?.text).toContain("protected path");
    expect(output).toContain("3 files not merged yet (.env, .ssh/id, secrets/k.txt)");
  }, 60_000);

  it("full-screen chat", async () => {
    const workspace = gitWorkspace({ "a.txt": "base\n" });
    roots.push(workspace);
    const provider = newFilesLane();
    const messages: TuiMessage[] = [];
    let busy: boolean | undefined;
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace },
      args: ["--model", "fixture", "--no-society-auto", "--lean"],
      workspaceRoot: workspace,
    });
    controllers.push(controller);
    const handlers: TuiEventHandlers = {
      onMessage: (message) => {
        messages.push(message);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        busy = status.busy ?? busy;
      },
      onApproval: (request) => {
        controller.resolveApproval(request.id, "once");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.dispatchSlash!("/background coder make the data files");
    // A command is not taken while the previous one still holds the composer.
    await vi.waitFor(
      () => {
        expect(
          controller
            .listProcesses?.()
            .some((entry) => entry.kind === "background-task" && entry.status === "done"),
        ).toBe(true);
        expect(busy).toBe(false);
      },
      { timeout: 15_000 },
    );
    controller.dispatchSlash!("/merge-task bg-1");
    await vi.waitFor(
      () =>
        expect(
          messages.some((message) => message.text.includes("merge receipt: merge-bg-1-")),
        ).toBe(true),
      { timeout: 15_000 },
    );
    await vi.waitFor(() => expect(busy).toBe(false), { timeout: 15_000 });
    controller.submit("read the rows again");
    await vi.waitFor(
      () => expect(provider.results.some((result) => result.turn === "other")).toBe(true),
      { timeout: 15_000 },
    );
    expectMergeTurnRead(provider);
  }, 60_000);
});
