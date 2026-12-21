// A lean run is not lost to a request longer than the model's context window (C7, phase-0 CHALLENGE §3 "C7."). On LAB
// glm5-audit bankruptcy (2026-10-19) the lean audit phase on vertex-maas:zai-org/glm-5-maas, a route that declares no
// limits, reached 202,687 input tokens; the next request was refused ("The input (202767 tokens) is longer than the
// model's context length (202752 tokens).") and the phase failed with its edits unrendered. REAL OmegaRuntime loop,
// real file tools, real sandbox, the lean profile; only the model is scripted, with a window it states only in a refusal.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelProviderHttpError, type Message, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const WINDOW = 20_000;
const DOCS = 8;

function text(message: Message): string {
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

/** The provider's count: the characters of the messages, call arguments and tool schemas at 3.6 a token (GLM-5's). */
function countTokens(request: ModelRequest): number {
  let chars = JSON.stringify(request.tools ?? []).length;
  for (const message of request.messages) {
    chars += text(message).length + 16;
    for (const call of message.toolCalls ?? []) chars += call.name.length + JSON.stringify(call.arguments ?? {}).length;
  }
  return Math.ceil(chars / 3.6);
}

/** Reads every document, writes the summary, answers; refuses a request past WINDOW in the LAB run's words. */
function windowedProvider(): ModelProvider & { readonly requests: ModelRequest[]; readonly refused: number[] } {
  const requests: ModelRequest[] = [];
  const refused: number[] = [];
  let accepted = 0;
  return {
    id: "vertex-maas:zai-org/glm-5-maas",
    supports: ["text"],
    requests,
    refused,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push({ ...request, messages: [...request.messages] });
      const input = countTokens(request);
      if (input > WINDOW) {
        refused.push(requests.length - 1);
        throw new ModelProviderHttpError(
          `Model provider ${this.id} failed: 400 [{\n  "error": {\n    "code": 400,\n    "message": "The input (${input} tokens) is longer than the model's context length (${WINDOW} tokens).",\n    "status": "INVALID_ARGUMENT"\n  }\n}\n]`,
          400
        );
      }
      const call = accepted;
      accepted += 1;
      const response: ModelResponse =
        call < DOCS
          ? { content: "", toolCalls: [{ id: `read-${call}`, name: "file_read", arguments: { path: `docs/doc-${call}.txt` } }] }
          : call === DOCS
            ? { content: "", toolCalls: [{ id: "write", name: "file_write", arguments: { path: "output/summary.md", content: "# Summary\nEvery document read.\n" } }] }
            : { content: "Summary written." };
      return { ...response, usage: { inputTokens: input, outputTokens: 20, totalTokens: input + 20 } };
    }
  };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-context-overflow-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("lean profile: a request longer than the model's context window", () => {
  it("is cut to fit the window the provider states in its refusal and sent once more, and the run completes", async () => {
    const workdir = join(root, "audit");
    mkdirSync(join(workdir, "docs"), { recursive: true });
    for (let doc = 0; doc < DOCS; doc += 1) {
      const lines = Array.from({ length: 300 }, (_, line) => `doc ${doc} clause ${line}: the parties agree to it.`);
      writeFileSync(join(workdir, "docs", `doc-${doc}.txt`), `${lines.join("\n")}\n`);
    }
    const provider = windowedProvider();
    const result = await createHarnessAgent({ provider, profile: leanProfile({ webSearch: false }), sandboxKind: "local" }).runTask({
      taskId: "audit",
      goal: "Read every file in docs/ and write output/summary.md.",
      workdir,
      allowedTools: ["file_read", "file_write"],
      maxTurns: 20
    });

    expect(result.status).toBe("completed");
    expect(result.output).toBe("Summary written.");
    expect(readFileSync(join(workdir, "output", "summary.md"), "utf8")).toContain("Every document read.");
    expect(provider.refused).toHaveLength(1);
    const retry = provider.requests[provider.refused[0]! + 1]!;
    const receipts = retry.messages.filter((m) => m.role === "tool" && text(m).startsWith("[Result removed to fit the context window: file_read docs/doc-0.txt"));
    expect(receipts).toHaveLength(1);
    expect(provider.requests.every((request, index) => provider.refused.includes(index) || countTokens(request) <= WINDOW)).toBe(true);
  });
});
