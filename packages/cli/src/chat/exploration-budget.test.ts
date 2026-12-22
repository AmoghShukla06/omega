import { describe, expect, it, vi } from "vitest";
import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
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

  it("uses the exploration controller to stop an unchanged route before the generic cap", () => {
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

  it("refuses the next exploration call with a visible budget notice", async () => {
    const execute = vi.fn(() => ({ content: "ok" }));
    const tool = withChatExplorationBudget([readTool(execute)])[0]!;
    const budget = createChatExplorationBudget("tiny");
    const context = contextWithBudget(budget);

    for (let index = 0; index < budget.limit; index += 1) {
      await tool.execute({ path: `file-${index}.ts` }, context);
    }

    await expect(tool.execute({ path: "one-more.ts" }, context)).rejects.toThrow(
      "Exploration budget exhausted",
    );
    expect(execute).toHaveBeenCalledTimes(budget.limit);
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
