import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { eraseChatSessions } from "./chat-session-erasure.js";
import { resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";
import {
  TOOL_OUTPUT_DIRECTORY,
  persistToolOutputArtifact,
  readToolOutputFile,
  restoredToolOutputMessages,
  writeToolOutputFile,
} from "./chat/tui/tool-output-artifacts.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("erasing a chat session's saved tool output", () => {
  it("removes the complete long tool outputs together with the session", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-erase-tool-output-"));
    dirs.push(dir);
    const sessions = path.join(dir, "chat-sessions.json");
    const receipts = path.join(dir, "receipts");
    mkdirSync(receipts);
    const store = new ChatSessionStoreV2(sessions, { notify: () => undefined });
    const record = await resolveSessionRecord(store, AGENT, "dana-1", "project-1");
    const outputRoot = path.join(chatSessionStoreV2Root(sessions), TOOL_OUTPUT_DIRECTORY);
    const written = writeToolOutputFile(
      outputRoot,
      "dana-1",
      "tool-1",
      "customer list and command output",
    );
    expect(written).toBeDefined();
    await persistToolOutputArtifact(store, record.id, {
      artifactId: written!.artifactId,
      name: "terminal_exec",
      state: "ok",
      outputPath: written!.outputPath,
    });
    expect(readToolOutputFile(written!.outputPath)).toBe("customer list and command output");

    const [receipt] = await eraseChatSessions(sessions, [(await store.get(record.id))!], receipts, {
      reason: "test",
      requestedBy: "test",
    });
    expect(receipt?.erased).toBe(true);
    expect(existsSync(written!.outputPath)).toBe(false);
    expect(existsSync(path.dirname(written!.outputPath))).toBe(false);
  });

  it("drops a restored card's saved path that is outside the store's tool-output directory", () => {
    const record = {
      metadata: {
        chatToolOutputArtifacts: [
          {
            artifactId: "a",
            name: "bash",
            state: "ok",
            outputPath: "/etc/tool-output/x/passwd.txt",
          },
          { artifactId: "b", name: "bash", state: "ok", outputPath: "/store/tool-output/s/b.txt" },
        ],
      },
    };
    const cards = restoredToolOutputMessages(record, "/store/tool-output");
    expect(cards.map((card) => card.tool?.outputPath)).toEqual([
      undefined,
      "/store/tool-output/s/b.txt",
    ]);
  });

  it("reads only a file with the saved tool output shape, whatever a record names", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-tool-output-read-"));
    dirs.push(dir);
    const elsewhere = path.join(dir, "notes.txt");
    writeFileSync(elsewhere, "not a tool output");
    expect(readToolOutputFile(elsewhere)).toBeUndefined();
    expect(
      readToolOutputFile(path.join(dir, TOOL_OUTPUT_DIRECTORY, "session", "x.json")),
    ).toBeUndefined();
  });
});
