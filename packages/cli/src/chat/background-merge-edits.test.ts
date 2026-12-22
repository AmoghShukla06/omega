import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ToolCall } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { gitWorkspace, LaneMergeProvider, writeFiles } from "./background-merge.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  await Promise.allSettled(controllers.splice(0).map((controller) => controller.shutdown?.()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Call = Omit<ToolCall, "id">;
const add = (value: string): string => `export const add = ${value};\n`;
const editTo = (from: string, to: string): Call => ({
  name: "edit_file",
  arguments: { path: "math.js", oldString: add(from), newString: add(to) },
});
const writeOf = (to: string): Call => ({
  name: "file_write",
  arguments: { path: "math.js", content: add(to) },
});
const NOT_MERGED = "1 file not merged yet (math.js); run /merge-task bg-1 for them";

/** The lane turns `add` into 2; the workspace has 3 by the time of the merge, unless `own` says otherwise. */
function laneStory(merge: () => readonly Call[], own = "3") {
  const workspace = gitWorkspace({ "math.js": add("1") });
  roots.push(workspace);
  const provider = new LaneMergeProvider({
    lane: (checkout) => {
      writeFiles(checkout, { "math.js": add("2") });
      writeFiles(workspace, { "math.js": add(own) });
    },
    merge,
  });
  return { workspace, provider, math: () => readFileSync(path.join(workspace, "math.js"), "utf8") };
}

/** Line chat; a step that is a function runs between two lines. */
async function lineChat(
  { workspace, provider }: Pick<ReturnType<typeof laneStory>, "workspace" | "provider">,
  steps: readonly (string | (() => void))[],
  options: { readonly args?: readonly string[]; readonly approve?: boolean } = {},
): Promise<readonly string[]> {
  let output = "";
  await chatCommand(["--model", "fixture", "--session", "merge-edits", ...(options.args ?? [])], {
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
      for (const step of steps) {
        if (typeof step === "string") yield step;
        else step();
      }
      yield "/exit";
    })(),
    confirm: async (request) => options.approve !== false || !/math\.js/u.test(request.command),
  });
  return output.split("\n").filter((line) => line.includes("merge receipt: "));
}

const MERGE = ["/background coder change the sum", "/tasks", "/merge-task bg-1"];

describe("a merge turn's file edits count however they were made", () => {
  it.each([
    ["an approved edit_file", [], editTo("3", "23")],
    ["an approved file_write", [], writeOf("23")],
    ["edit_file with full access", ["--yolo"], editTo("3", "23")],
    ["file_write with full access", ["--yolo"], writeOf("23")],
  ] as const)(
    "%s settles a file whose changes conflict, and the checkout goes",
    async (_name, args, call) => {
      const story = laneStory(() => [call]);
      const receipts = await lineChat(story, MERGE, { args });
      expect(story.math()).toBe(add("23"));
      expect(receipts).toEqual([expect.stringMatching(/ · applied · 1 file edit$/)]);
      expect(existsSync(story.provider.checkout)).toBe(false);
    },
    60_000,
  );

  it.each([
    ["declined", editTo("3", "23"), false],
    ["failed", editTo("no such line", "23"), true],
    [
      "made by a shell command",
      { name: "shell", arguments: { command: "echo '// formatted' >> math.js" } },
      true,
    ],
  ] as const)(
    "an edit that was %s leaves the file unmerged, and the checkout stays",
    async (_name, call, approve) => {
      const story = laneStory(() => [call]);
      let kept = false;
      const receipts = await lineChat(
        story,
        [
          ...MERGE,
          () => {
            kept = existsSync(story.provider.checkout);
          },
        ],
        { approve },
      );
      expect(receipts).toEqual([
        expect.stringContaining(` · no_changes · 0 file edits · ${NOT_MERGED}`),
      ]);
      expect(kept).toBe(true);
      expect(story.math().includes("formatted")).toBe(call.name === "shell");
    },
    60_000,
  );

  describe.each([
    ["with approvals", []],
    ["with full access", ["--yolo"]],
  ] as const)("%s", (_mode, args) => {
    it.each([
      [
        "edits the file and takes the edit back",
        [editTo("3", "9"), editTo("9", "3")],
        "-export const add = 9;",
      ],
      ["writes the text the file already holds", [writeOf("3")], '"unchanged":true'],
      [
        "takes its edit back with a shell command",
        [
          editTo("3", "9"),
          { name: "shell", arguments: { command: "sed -i.bak s/9/3/ math.js && rm math.js.bak" } },
        ],
        "exitCode=0",
      ],
    ] as const)(
      "a merge turn that %s leaves it unmerged, and the checkout stays",
      async (_name, calls, lastAnswer) => {
        const story = laneStory(() => calls);
        let kept = false;
        const receipts = await lineChat(
          story,
          [
            ...MERGE,
            () => {
              kept = existsSync(story.provider.checkout);
            },
          ],
          { args },
        );
        expect(story.math()).toBe(add("3"));
        // The calls went through: the file is the same because of what they did.
        const answers = story.provider.results.find((result) => result.turn === "merge")!.text;
        expect(answers).toContain(lastAnswer);
        expect(answers).not.toContain('"ok":false');
        expect(receipts).toEqual([
          expect.stringContaining(` · no_changes · 0 file edits · ${NOT_MERGED}`),
        ]);
        expect(kept).toBe(true);
      },
      60_000,
    );
  });

  it.each([
    ["one turn settled a conflict and the next merges the rest", [], undefined],
    [
      "a rewind took the settled conflict back in between",
      ["/rewind 1 --files --yes"],
      "1 file not merged yet (math.js)",
    ],
  ] as const)(
    "%s",
    async (_name, between, left) => {
      const workspace = gitWorkspace({ "math.js": add("1"), "notes.md": "old\n" });
      roots.push(workspace);
      const calls: Call[] = [
        editTo("3", "23"),
        { name: "edit_file", arguments: { path: "notes.md", oldString: "old", newString: "new" } },
      ];
      const provider = new LaneMergeProvider({
        lane: (checkout) => {
          writeFiles(checkout, { "math.js": add("2"), "notes.md": "new\n" });
          writeFiles(workspace, { "math.js": add("3") });
        },
        merge: () => calls.splice(0, 1),
      });
      let kept = false;
      const receipts = await lineChat({ workspace, provider }, [
        ...MERGE,
        ...between,
        "/merge-task bg-1",
        () => {
          kept = existsSync(provider.checkout);
        },
      ]);
      expect(receipts).toEqual([
        expect.stringContaining(" · applied · 1 file edit · 1 file not merged yet (notes.md)"),
        left === undefined
          ? expect.stringMatching(/ · applied · 1 file edit$/)
          : expect.stringContaining(` · applied · 1 file edit · ${left}`),
      ]);
      expect(kept).toBe(left !== undefined);
    },
    60_000,
  );

  it("still counts edit_file once the checkout is gone, together with what an earlier merge turn wrote", async () => {
    const calls: Call[] = [
      editTo("1", "2"),
      { name: "edit_file", arguments: { path: "notes.md", oldString: "old", newString: "new" } },
    ];
    const workspace = gitWorkspace({ "math.js": add("1"), "notes.md": "old\n" });
    roots.push(workspace);
    const provider = new LaneMergeProvider({
      lane: (checkout) => writeFiles(checkout, { "math.js": add("2"), "notes.md": "new\n" }),
      merge: () => calls.splice(0, 1),
    });
    const receipts = await lineChat({ workspace, provider }, [
      ...MERGE,
      () => rmSync(provider.checkout, { recursive: true, force: true }),
      "/merge-task bg-1",
    ]);
    expect(receipts).toEqual([
      expect.stringContaining(" · applied · 1 file edit · 1 file not merged yet (notes.md)"),
      expect.stringMatching(/ · applied · 1 file edit$/),
    ]);
  }, 60_000);

  it.each([
    ["an approved edit_file", [], editTo("3", "23")],
    ["file_write with full access", ["--yolo"], writeOf("23")],
  ] as const)(
    "full-screen chat: %s",
    async (_name, args, call) => {
      const story = laneStory(() => [call]);
      const messages: string[] = [];
      let busy: boolean | undefined;
      const controller = createLiveTuiController({
        io: {
          provider: story.provider,
          memory: new InMemoryMemoryStore(),
          workspace: story.workspace,
        },
        args: ["--model", "fixture", "--no-society-auto", "--lean", ...args],
        workspaceRoot: story.workspace,
      });
      controllers.push(controller);
      const handlers: TuiEventHandlers = {
        onMessage: (message) => {
          messages.push(message.text);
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
      controller.dispatchSlash!("/background coder change the sum");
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
        () => expect(messages.filter((text) => text.includes("merge receipt: "))).toHaveLength(1),
        { timeout: 15_000 },
      );
      expect(messages.find((text) => text.includes("merge receipt: "))).toMatch(
        / · applied · 1 file edit$/,
      );
      expect(story.math()).toBe(add("23"));
      expect(existsSync(story.provider.checkout)).toBe(false);
    },
    60_000,
  );
});
