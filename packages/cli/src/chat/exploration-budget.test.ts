import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createCorePersonalTools,
  type ModelProvider,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import {
  createChatExplorationBudget,
  estimateChatExplorationCalls,
  withChatExplorationBudget,
} from "./exploration-budget.js";

function contextWithBudget(
  budget: ReturnType<typeof createChatExplorationBudget>,
): ToolExecutionContext {
  return { runContext: { explorationBudget: budget } } as ToolExecutionContext;
}

function readTool(execute: ToolDefinition["execute"]): ToolDefinition {
  return { name: "file_read", execute } as ToolDefinition;
}

describe("chat exploration budget", () => {
  it("scales with request size and explicit file targets", () => {
    const short = estimateChatExplorationCalls("fix the bug");
    const targeted = estimateChatExplorationCalls(
      "Inspect packages/cli/src/chat/live.ts and packages/core/src/runtime.ts, then fix the issue. " +
        "x".repeat(360),
    );

    expect(short).toBe(12);
    expect(targeted).toBeGreaterThan(short);
    expect(targeted).toBeLessThanOrEqual(24);
  });

  it("finds the files a request names, without the text around them", () => {
    const budget = createChatExplorationBudget(
      "Fix src/a.ts, ../lib/b.test.tsx and ./c.mjs. Skip docs/ and README; a.ts/b is a.ts again, src/a.ts too.",
    );
    expect(budget.targetFiles).toEqual(["src/a.ts", "../lib/b.test.tsx", "./c.mjs", "a.ts"]);
  });

  it.each(["-", ".", "/", "a/", "a."])("reads a pasted run of %j in linear time", (unit) => {
    const pasted = `${unit.repeat(100_000)}!`;
    const started = performance.now();
    estimateChatExplorationCalls(pasted);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("uses the exploration controller to stop an unchanged route", () => {
    const budget = createChatExplorationBudget("read a.ts");

    expect(budget.claim("file_read", { path: "a.ts" }).allowed).toBe(true);
    expect(budget.claim("file_read", { path: "a.ts" }).allowed).toBe(true);
    const stopped = budget.claim("file_read", { path: "a.ts" });

    expect(stopped.allowed).toBe(false);
    expect(stopped.notice).toContain("repeated unchanged reads");
    expect(budget.used).toBe(2);
  });

  it("pages through one large file without calling it a repeated route", () => {
    const budget = createChatExplorationBudget("read big.ts");
    for (const offset of [1, 201, 401]) {
      expect(budget.claim("file_read", { path: "big.ts", offset, limit: 200 }).allowed).toBe(true);
    }
  });

  it("treats searches that differ only in glob or include as different routes", () => {
    const budget = createChatExplorationBudget("find the handler");
    for (const glob of ["*.ts", "*.tsx", "*.js"]) {
      expect(budget.claim("grep", { pattern: "handler", glob }).allowed).toBe(true);
    }
  });

  it("allows a re-read after another tool changed the workspace", async () => {
    const execute = vi.fn(() => ({ content: "ok" }));
    const [read, edit] = withChatExplorationBudget([
      readTool(execute),
      { name: "edit_file", execute } as unknown as ToolDefinition,
    ]);
    const budget = createChatExplorationBudget("fix a.ts");
    const context = contextWithBudget(budget);
    for (let round = 0; round < 4; round += 1) {
      await read!.execute({ path: "a.ts" }, context);
      await edit!.execute({ path: "a.ts" }, context);
    }
    expect(execute).toHaveBeenCalledTimes(8);
  });

  it("lets one turn read 30 files, with one hint to the model and no refusal", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-exploration-"));
    try {
      const names = Array.from({ length: 30 }, (_, index) => `file-${index}.txt`);
      for (const name of names) writeFileSync(path.join(root, name), `content of ${name}\n`);
      const provider: ModelProvider = {
        id: "reads-thirty-files",
        supports: ["text"],
        async generate(request) {
          const done = request.messages.filter((message) => message.role === "tool").length;
          const next = names.slice(done, done + 10);
          return next.length === 0
            ? { content: "done" }
            : {
                content: "",
                toolCalls: next.map((name) => ({
                  id: `read-${name}`,
                  name: "file_read",
                  arguments: { path: name },
                })),
              };
        },
      };
      const tools = new ToolRegistry();
      for (const tool of withChatExplorationBudget(createCorePersonalTools())) tools.register(tool);
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools,
        sandboxFactory: () => new LocalSandbox({ root, allowNetwork: false }),
        maxTurns: 5,
      });
      const budget = createChatExplorationBudget(
        "Rename the helper constants in every file under src",
      );
      const output = await runtime.run(
        {
          id: "reader",
          name: "Reader",
          instructions: "Read.",
          model: provider.id,
          tools: ["file_read"],
          sandbox: { mode: "local" },
        },
        { input: "Rename the helper constants in every file under src" },
        { runContext: { explorationBudget: budget } },
      );

      expect(budget.limit).toBe(12);
      expect(output.content).toBe("done");
      expect(output.toolResults).toHaveLength(30);
      expect(output.toolResults.filter((result) => result.error !== undefined)).toEqual([]);
      const contents = output.toolResults.map(
        (result) => result.content as { content?: string; hint?: string },
      );
      expect(contents.map((content) => content.content?.trim())).toEqual(
        names.map((name) => `content of ${name}`),
      );
      expect(contents.flatMap((content) => content.hint ?? [])).toEqual([
        expect.stringContaining("Nothing is blocked"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a result's own hint, and a result that is not an object, as they are", async () => {
    for (const result of [{ hint: "own hint" }, "plain text"]) {
      const tool = withChatExplorationBudget([readTool(() => result)])[0]!;
      const context = contextWithBudget(createChatExplorationBudget("tiny"));
      for (let index = 0; index < 14; index += 1)
        expect(await tool.execute({ path: `file-${index}.ts` }, context)).toEqual(result);
    }
  });

  it("does not cap tools when a host does not provide a task budget", async () => {
    const execute = vi.fn(() => ({ content: "ok" }));
    const tool = withChatExplorationBudget([readTool(execute)])[0]!;

    await tool.execute({ path: "a.ts" }, {} as ToolExecutionContext);
    await tool.execute({ path: "a.ts" }, {} as ToolExecutionContext);
    await tool.execute({ path: "a.ts" }, {} as ToolExecutionContext);

    expect(execute).toHaveBeenCalledTimes(3);
  });
});
