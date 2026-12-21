import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { captureOutput, scriptedLines } from "./organism-acceptance-fixtures/io.js";

it("line-mode chat keeps the conversational recall profile when no memoryPolicy is configured", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-memory-profile-"));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  vi.stubEnv("OMEGA_HOME", workspace);
  vi.stubEnv("OMEGA_CHAT_MEMORY_PROFILE", "conversational-fixed50");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "fixture-memory-profile",
    supports: ["text"],
    async generate(request) {
      seen.push(request);
      return { content: "ok", usage: { inputTokens: 5, outputTokens: 1 } };
    },
  };
  await chatCommand(["--json", "--no-tui", "--model", provider.id, "--session", "profile-proof"], {
    stdout: captureOutput().stdout,
    provider,
    workspace,
    env: { OMEGA_HOME: workspace },
    isTty: false,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines(["hello", "/exit"]),
  });
  const memory = seen.find((request) => request.agent.memory !== undefined)?.agent.memory;
  expect(memory).toMatchObject({
    topK: 10,
    contextBudget: 2048,
    retrieval: { replyPromotion: true },
  });
}, 30_000);
