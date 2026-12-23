/** /undo and /redo in the full-screen chat for turns whose old bytes it does not hold: real turns, real file tools. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

type Call = readonly [tool: string, input: JsonObject];
/** Answers `turn N` with the calls of turn N, one at a time. With `sameId` every call of the chat has the same id. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private readonly asked: number[] = [];
  constructor(
    private readonly turns: readonly (readonly Call[])[],
    private readonly sameId = false,
  ) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (/skeptic|verifier|monitor|critic/u.test(request.agent.id)) {
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    }
    const all = JSON.stringify(request.messages);
    const turn = this.turns
      .map((_calls, index) => all.includes(`turn ${index + 1}:`))
      .lastIndexOf(true);
    const next = (this.turns[turn] ?? []).findIndex((_call, index) =>
      this.sameId ? index >= (this.asked[turn] ?? 0) : !all.includes(`call-${turn}-${index}`),
    );
    if (all.includes("continuation]") || next < 0) return { content: "FINAL ANSWER: done" };
    const [tool, input] = this.turns[turn]![next]!;
    this.asked[turn] = next + 1;
    return {
      content: "",
      toolCalls: [
        {
          id: this.sameId ? "call" : `call-${turn}-${next}`,
          name: tool as ToolCall["name"],
          arguments: input,
        },
      ],
    };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const FULL_ACCESS = ["--dangerously-allow-all-tools"];
async function chat(
  files: Record<string, string | Buffer>,
  turns: readonly (readonly Call[])[],
  flags: readonly string[],
  sameId = false,
) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-undo-diff-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-undo-diff-ws-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    for (const directory of [home, workspace]) rmSync(directory, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(workspace, name)), { recursive: true });
    writeFileSync(path.join(workspace, name), content);
  }
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "ceremony",
    env: process.env,
  });
  const messages: string[] = [];
  let settled = 0;
  const controller = createLiveTuiController({
    io: {
      provider: new ScriptedProvider(turns, sameId),
      memory: new InMemoryMemoryStore(),
      workspace,
      env: process.env,
    },
    args: [
      "--model",
      "fixture",
      "--session",
      "undo-diff",
      "--max-retries",
      "0",
      "--no-society-auto",
      ...flags,
    ],
    workspaceRoot: workspace,
  });
  cleanup.push(() => controller.stop());
  const nothing = (): void => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message.text),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
    },
    onApproval: (request) => void controller.resolveApproval(request.id, "once"),
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  for (let turn = 1; turn <= turns.length; turn += 1) {
    controller.submit(`turn ${turn}: change the files`);
    await vi.waitFor(() => expect(settled).toBeGreaterThanOrEqual(turn), { timeout: 40_000 });
  }
  const say = (run: () => void): string => {
    const from = messages.length;
    run();
    return messages.slice(from).join("\n");
  };
  return {
    undo: (force?: boolean) => say(() => controller.undoEdits!(force)),
    redo: (force?: boolean) => say(() => controller.redoEdits!(force)),
    read: (name: string) => readFileSync(path.join(workspace, name)),
    at: (name: string) => path.join(workspace, name),
    put: (name: string, content: string) => writeFileSync(path.join(workspace, name), content),
  };
}
const write = (file: string, content: string): Call => ["file_write", { path: file, content }];
const LATIN1 = Buffer.from("caf\u00e9\nfoo\n", "latin1");

describe("/undo of a turn from its diffs", () => {
  it("leaves a file alone that it cannot rebuild exactly, names it, and goes on to the turn before", async () => {
    const { undo, read } = await chat(
      { "a.txt": LATIN1, "b.txt": "old\n" },
      [[write("b.txt", "new\n")], [write("a.txt", "caf\ufffd\nbar\n")]],
      FULL_ACCESS,
    );
    expect(undo()).toMatch(
      /^couldn't undo a\.txt: its old content cannot be rebuilt exactly .*Nothing was changed\. Run \/undo again/u,
    );
    expect(read("a.txt").toString()).toBe("caf\ufffd\nbar\n");
    expect(read("b.txt").toString()).toBe("new\n");
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("old\n");
  }, 120_000);

  it("undoes what it can of a turn, /redo puts only that back, and neither writes over a later change", async () => {
    const { undo, redo, read, put } = await chat(
      { "a.txt": LATIN1, "b.txt": "one\ntwo\n" },
      [
        [
          write("a.txt", "new\n"),
          ["edit_file", { path: "b.txt", oldString: "two", newString: "three" }],
          write("b.txt", "one\nthree\nfour\n"),
        ],
      ],
      FULL_ACCESS,
    );
    put("b.txt", "one\nthree\nfour\nmine\n");
    expect(undo()).toMatch(/^couldn't undo .*b\.txt: the file is not as Omega left it/u);
    expect(read("b.txt").toString()).toBe("one\nthree\nfour\nmine\n");
    put("b.txt", "one\nthree\nfour\n");
    expect(undo()).toMatch(
      /undid 1 file change .*left alone: a\.txt: its old content cannot be rebuilt/u,
    );
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["new\n", "one\ntwo\n"]);
    put("b.txt", "mine\n");
    expect(redo()).toMatch(/^couldn't redo b\.txt: the file is not as Omega left it/u);
    expect(read("b.txt").toString()).toBe("mine\n");
    put("b.txt", "one\ntwo\n");
    expect(redo()).toContain("redid 1 file change");
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual([
      "new\n",
      "one\nthree\nfour\n",
    ]);
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("one\ntwo\n");
  }, 120_000);

  it("with --force takes the edit out of a changed file after keeping a copy, but never writes damaged text", async () => {
    const lines = Array.from({ length: 20 }, (_value, index) => `line ${index}\n`).join("");
    const { undo, redo, read, put } = await chat(
      { "a.txt": LATIN1, "b.txt": lines },
      [
        [write("a.txt", "caf\ufffd\nbar\n")],
        [["edit_file", { path: "b.txt", oldString: "line 3\n", newString: "three\n" }]],
      ],
      FULL_ACCESS,
    );
    const mine = `${read("b.txt").toString()}mine\n`;
    put("b.txt", mine);
    expect(undo()).toMatch(/^couldn't undo b\.txt: .*Nothing was changed\. \/undo --force/u);
    const copy = /\.omega\/undo-copies\/\S+-b\.txt/u.exec(undo(true))![0];
    expect(read(copy).toString()).toBe(mine);
    expect(read("b.txt").toString()).toBe(`${lines}mine\n`);
    put("b.txt", "other\n");
    expect(redo()).toMatch(/^couldn't redo b\.txt: .*\/redo --force/u);
    expect(redo(true)).toMatch(/redid 1 file change .*undo-copies/u);
    expect(read("b.txt").toString()).toBe(mine);
    undo(true);
    const refused = undo(true);
    expect(refused).toMatch(/^couldn't undo a\.txt: its old content cannot be rebuilt exactly/u);
    expect(refused).not.toContain("--force");
    expect(read("a.txt").toString()).toBe("caf\ufffd\nbar\n");
  }, 120_000);

  it("finishes each /undo and /redo before the next one, when they are sent without a pause", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "one\n" },
      [[write("a.txt", "two\n")], [write("a.txt", "three\n")]],
      FULL_ACCESS,
    );
    // Nothing is awaited in between: a script or a pasted pair of lines sends them like this.
    const said = [undo(), undo(), redo(), redo(), undo(), redo()];
    expect(said.map((text) => /^. (undid|redid) 1 file change\b/u.exec(text)?.[1])).toEqual([
      "undid",
      "undid",
      "redid",
      "redid",
      "undid",
      "redid",
    ]);
    expect(read("a.txt").toString()).toBe("three\n");
  }, 120_000);

  it("leaves a file alone whose bytes were dropped from a long history", async () => {
    const large = Buffer.alloc(17 * 1024 * 1024, Buffer.from("caf\u00e9 au lait\n", "latin1"));
    const { undo, read } = await chat(
      { "small.txt": LATIN1, "large.txt": large },
      [
        [write("small.txt", "caf\ufffd\nbar\n")],
        [["file_write", { path: "large.txt", content: "new\n", overwrite: true }]],
      ],
      [],
    );
    expect(undo()).toContain("restored large.txt");
    expect(read("large.txt").equals(large)).toBe(true);
    expect(undo()).toMatch(/^couldn't undo small\.txt: its old content cannot be rebuilt exactly/u);
    expect(read("small.txt").toString()).toBe("caf\ufffd\nbar\n");
    expect(undo()).toContain("othing to undo");
  }, 120_000);
});

describe("/undo when the file of the last turn is already as before it", () => {
  it.each([
    ["the user deleted the file it made", "new.txt", undefined],
    ["the user put the old text back", "b.txt", "b\n"],
  ])(
    "says so and leaves the turn before alone when %s",
    async (_name, file, back) => {
      const { undo, redo, read, at, put } = await chat(
        { "a.txt": "old\n", "b.txt": "b\n" },
        [[write("a.txt", "new\n")], [write(file, "text\n")]],
        FULL_ACCESS,
      );
      if (back === undefined) rmSync(at(file));
      else put(file, back);
      expect(undo()).toMatch(
        /^nothing to undo in the last turn: \S+ is already as before it\. Nothing was changed\. Run \/undo again/u,
      );
      expect(read("a.txt").toString()).toBe("new\n");
      expect(undo()).toContain("undid 1 file change");
      expect(read("a.txt").toString()).toBe("old\n");
      redo();
      expect(read("a.txt").toString()).toBe("new\n");
    },
    120_000,
  );

  it("passes over turns that were undone from the held bytes, and does not get stuck on them", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "a0\n", "b.txt": "b0\n" },
      [
        [["edit_file", { path: "b.txt", oldString: "b0", newString: "b1" }]],
        [write("a.txt", "a1\n")],
        [write("a.txt", "a2\n")],
      ],
      [],
    );
    undo();
    undo();
    redo();
    expect(read("a.txt").toString()).toBe("a1\n");
    undo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a0\n", "b1\n"]);
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("b0\n");
    expect(undo()).toContain("othing to undo");
  }, 120_000);
});

describe("/undo and /redo of more than one change", () => {
  it("can try the file of a turn again that was left alone", async () => {
    const { undo, redo, read, put } = await chat(
      { "a.txt": "a0\n", "b.txt": "b0\n" },
      [[write("a.txt", "a1\n"), write("b.txt", "b1\n")]],
      FULL_ACCESS,
    );
    put("b.txt", "mine\n");
    expect(undo()).toMatch(/undid 1 file change .*left alone: b\.txt: .*\/undo --force tries it/u);
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a0\n", "mine\n"]);
    expect(undo()).toMatch(/^couldn't undo b\.txt: the file is not as Omega left it/u);
    put("b.txt", "b1\n");
    expect(undo()).toContain("undid 1 file change");
    expect(read("b.txt").toString()).toBe("b0\n");
    redo();
    redo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["a1\n", "b1\n"]);
  }, 120_000);

  it("tries the whole file again when its edits named it in two ways", async () => {
    const lines = Array.from({ length: 24 }, (_line, index) => `line ${index}\n`).join("");
    const { undo, read, put } = await chat(
      { "a.txt": lines, "b.txt": "b0\n" },
      [
        [
          write("b.txt", "b1\n"),
          ["edit_file", { path: "a.txt", oldString: "line 2\n", newString: "two\n" }],
          ["edit_file", { path: "./a.txt", oldString: "line 12\n", newString: "twelve\n" }],
        ],
      ],
      FULL_ACCESS,
    );
    put("a.txt", `${read("a.txt").toString()}mine\n`);
    expect(undo()).toContain("undid 1 file change");
    expect(undo(true)).toContain("undid 1 file change");
    expect(read("a.txt").toString()).toBe(`${lines}mine\n`);
  }, 120_000);

  it("knows which edit it took back when every call has the same id", async () => {
    const { undo, read } = await chat(
      { "a.txt": "one\n", "b.txt": "b0\n" },
      [
        [["edit_file", { path: "b.txt", oldString: "b0", newString: "b1" }]],
        [write("a.txt", "x\n")],
        [["edit_file", { path: "a.txt", oldString: "x", newString: "one" }]],
        [["edit_file", { path: "a.txt", oldString: "one", newString: "y" }]],
      ],
      [],
      true,
    );
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["y\n", "b1\n"]);
    undo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["one\n", "b1\n"]);
    undo();
    expect([read("a.txt").toString(), read("b.txt").toString()]).toEqual(["one\n", "b0\n"]);
  }, 120_000);

  it("puts an edit_file and a file_write of one file back in the order they were made", async () => {
    const { undo, redo, read } = await chat(
      { "a.txt": "a0\n" },
      [
        [["edit_file", { path: "a.txt", oldString: "a0", newString: "a1" }]],
        [write("a.txt", "a2\n")],
      ],
      [],
    );
    const steps = [undo, undo, redo, redo, undo, undo].map((step) => {
      step();
      return read("a.txt").toString();
    });
    expect(steps).toEqual(["a1\n", "a0\n", "a1\n", "a2\n", "a1\n", "a0\n"]);
  }, 120_000);
});

describe.each([
  ["with the old bytes held", []],
  ["with only a diff", FULL_ACCESS],
])("where /redo may write, %s", (_name, flags) => {
  it.each([
    ["the file is now a link to a new file outside", "n.txt", "n.txt"],
    ["its folder is now a link to outside", "d/n.txt", "d"],
  ])(
    "writes nothing when %s",
    async (_case, file, link) => {
      const outside = mkdtempSync(path.join(tmpdir(), "omega-undo-outside-"));
      cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
      const { undo, redo, at, read } = await chat({}, [[write(file, "new\n")]], flags);
      undo();
      expect(existsSync(at(file))).toBe(false);
      rmSync(at(link), { recursive: true, force: true });
      symlinkSync(link === file ? path.join(outside, "n.txt") : outside, at(link));
      for (const force of [false, true])
        expect(redo(force)).toMatch(
          /^couldn't redo \S*n\.txt: it is outside the workspace, or in \.git/u,
        );
      expect(readdirSync(outside)).toEqual([]);
      rmSync(at(link));
      if (link !== file) mkdirSync(at(link));
      redo();
      expect(read(file).toString()).toBe("new\n");
    },
    120_000,
  );
});

describe("/undo after a hook changed the file Omega wrote", () => {
  const hooks = JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "file_write", command: ["/bin/sh", "-c", "echo formatted >> a.txt"] },
      ],
    },
  });
  const turn = [[write("a.txt", "new\n")]];

  it("counts what the hook did as Omega's, and a later change as somebody else's", async () => {
    const { undo, redo, read, put } = await chat(
      { "a.txt": "old\n", ".omega/hooks.json": hooks },
      turn,
      [],
    );
    expect(read("a.txt").toString()).toBe("new\nformatted\n");
    expect(undo()).toContain("restored a.txt");
    expect(read("a.txt").toString()).toBe("old\n");
    redo();
    put("a.txt", `${read("a.txt").toString()}mine\n`);
    expect(undo()).toContain("the file is not as Omega left it");
    expect(read("a.txt").toString()).toBe("new\nmine\n");
  }, 120_000);

  it("asks for --force when the chat has only the diff", async () => {
    const { undo, read } = await chat(
      { "a.txt": "old\n", ".omega/hooks.json": hooks },
      turn,
      FULL_ACCESS,
    );
    expect(read("a.txt").toString()).toBe("new\nformatted\n");
    expect(undo()).toMatch(
      /^couldn't undo a\.txt: the file is not as Omega left it.*\/undo --force/u,
    );
    expect(read("a.txt").toString()).toBe("new\nformatted\n");
  }, 120_000);
});
