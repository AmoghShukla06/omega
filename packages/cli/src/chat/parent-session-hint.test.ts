import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findParentSavedSessionsHint } from "../chat-command.js";
import { resolveProjectId } from "./agent-runtime.js";
import { openChatSessionStore, persistTranscript, resolveSessionRecord } from "./session-controls.js";
import { chatSessionRecordFileName, chatSessionStoreV2Root } from "./session-store-v2.js";

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else snapshot[path.relative(root, file)] = (await readFile(file)).toString("base64");
    }
  }
  await visit(root);
  return snapshot;
}

describe("parent saved-session hint", () => {
  it("reports saved sessions in the nearest parent without changing the workspace", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-parent-hint-"));
    const child = path.join(root, "packages", "web");
    try {
      const store = openChatSessionStore([], root, { notify: () => undefined });
      const projectId = resolveProjectId([], root);
      const record = await resolveSessionRecord(store, { id: "omega-chat" } as never, "parent-session", projectId);
      await persistTranscript(store, record.id, [
        { role: "user", content: "saved question" },
        { role: "assistant", content: "saved answer" },
      ]);

      await expect(findParentSavedSessionsHint(child)).resolves.toContain(
        `The parent folder ${root} has 1 saved session: run omega chat --continue there (or pass --workspace ${root}).`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a legacy-only parent store without creating or changing anything", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-parent-hint-legacy-"));
    const child = path.join(root, "packages", "web");
    try {
      const store = openChatSessionStore([], root, { notify: () => undefined });
      const record = await resolveSessionRecord(store, { id: "omega-chat" } as never, "legacy-session", resolveProjectId([], root));
      await persistTranscript(store, record.id, [
        { role: "user", content: "saved question" },
        { role: "assistant", content: "saved answer" },
      ]);
      const v2File = path.join(chatSessionStoreV2Root(path.join(root, ".omega", "chat-sessions.json")), "records", chatSessionRecordFileName(record.id));
      const legacy = await readFile(v2File, "utf8");
      rmSync(chatSessionStoreV2Root(path.join(root, ".omega", "chat-sessions.json")), { recursive: true, force: true });
      const legacyPath = path.join(root, ".omega", "chat-sessions.json");
      await writeFile(legacyPath, `[${legacy}]`, "utf8");
      const before = await snapshotTree(path.join(root, ".omega"));

      await expect(findParentSavedSessionsHint(child)).resolves.toContain("has 1 saved session");
      await expect(snapshotTree(path.join(root, ".omega"))).resolves.toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not inspect a parent when the launch selects a shared session store", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-parent-hint-configured-"));
    try {
      await expect(findParentSavedSessionsHint(path.join(root, "child"), [], { OMEGA_CHAT_STATE_DIR: path.join(root, "state") })).resolves.toBe("");
      await expect(findParentSavedSessionsHint(path.join(root, "child"), ["--session-store", path.join(root, "sessions.json")], {})).resolves.toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
