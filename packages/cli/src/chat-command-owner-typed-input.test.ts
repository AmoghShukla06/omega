// `omega chat` is an interactive owner surface. A turn whose model input is the line the owner typed runs with
// the run option `inputAuthoredByOwner: true`; a turn whose input the chat augmented (an `@file` mention) runs without it.
// Synthetic data only.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OmegaRuntime,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "./chat-command.js";

class ReplyProvider implements ModelProvider {
  readonly id = "fixture-owner-typed";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield {
      kind: "model.stream.completed",
      response: { content: "ok", usage: { inputTokens: 3, outputTokens: 1 } },
    };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("omega chat marks an owner-typed turn", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-owner-typed-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  });

  /** The input text and `inputAuthoredByOwner` of each model-turn run the chat starts for `lines`. */
  async function runsFor(
    lines: readonly string[],
  ): Promise<{ input: unknown; ownerTyped: unknown }[]> {
    const seen: { input: unknown; ownerTyped: unknown }[] = [];
    const original = OmegaRuntime.prototype.run;
    vi.spyOn(OmegaRuntime.prototype, "run").mockImplementation(function (
      this: OmegaRuntime,
      agent,
      input,
      options,
    ) {
      if (typeof input?.input === "string" && lines.includes(input.input.split("\n")[0] ?? "")) {
        seen.push({
          input: input.input,
          ownerTyped: (options as Record<string, unknown> | undefined)?.inputAuthoredByOwner,
        });
      }
      return original.call(this, agent, input, options);
    });
    await chatCommand(
      ["--no-tui", "--model", "fixture-owner-typed", "--session", "owner-typed-k"],
      {
        stdout: {
          write() {
            return true;
          },
        },
        provider: new ReplyProvider(),
        isTty: false,
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: { OMEGA_HOME: workspace },
        stdin: scripted([...lines, "/exit"]),
      },
    );
    return seen;
  }

  it("RED-1368-C1: a typed line runs with inputAuthoredByOwner: true", async () => {
    const runs = await runsFor(["From now on, reply in French."]);
    expect(runs).toEqual([{ input: "From now on, reply in French.", ownerTyped: true }]);
  });

  it("GUARD-1368-C2: a line the chat augments with file content runs without the flag", async () => {
    writeFileSync(path.join(workspace, "notes.txt"), "Kitchen scale readings in grams.\n");
    const line = "Summarise @notes.txt please.";
    const runs = await runsFor([line]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.input).not.toBe(line);
    expect(runs[0]!.ownerTyped).toBeUndefined();
  });
});
