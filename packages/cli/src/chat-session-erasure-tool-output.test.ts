import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { eraseChatSessions } from "./chat-session-erasure.js";
import { resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";
import { memoryCommand } from "./memory-command.js";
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

describe.skipIf(process.platform === "win32")("a saved tool output folder that is a link", () => {
  /** One saved session with one long tool output, and a folder outside the store with a file of the same name. */
  async function seed() {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-tool-output-link-"));
    dirs.push(dir);
    const sessions = path.join(dir, "chat-sessions.json");
    const root = chatSessionStoreV2Root(sessions);
    const outputRoot = path.join(root, TOOL_OUTPUT_DIRECTORY);
    const store = new ChatSessionStoreV2(sessions, { notify: () => undefined });
    const record = await resolveSessionRecord(store, AGENT, "dana-1", "project-1");
    const { artifactId, outputPath } = writeToolOutputFile(outputRoot, "dana-1", "tool-1", "text")!;
    await persistToolOutputArtifact(store, record.id, {
      artifactId,
      name: "terminal_exec",
      state: "ok",
      outputPath,
    });
    const elsewhere = path.join(dir, "elsewhere");
    const sessionFolder = path.basename(path.dirname(outputPath));
    const kept = path.join(elsewhere, sessionFolder, path.basename(outputPath));
    mkdirSync(path.dirname(kept), { recursive: true });
    writeFileSync(kept, "not a tool output of this store");
    const recordFile = path.join(root, "records", `${record.id}.json`);
    const erase = async (...args: string[]) => {
      const out: string[] = [];
      const code = await memoryCommand(
        [
          ...["erase", "--workspace-id", "project-1", "--transcripts", "--json"],
          ...["--store", path.join(dir, "memory.json"), "--session-store", sessions],
          ...["--receipt-dir", path.join(dir, "receipts"), ...args],
        ],
        { stdout: { write: (text: string) => out.push(text) }, stdin: (async function* () {})() },
      );
      return { code, body: JSON.parse(out.join("")) as Record<string, unknown> };
    };
    return { dir, sessions, outputRoot, outputPath, elsewhere, kept, recordFile, erase };
  }
  const linkTo = (link: string, target: string) => {
    renameSync(link, `${link}.moved`);
    symlinkSync(target, link);
  };

  it("stops an erase, and its dry run, before anything is removed", async () => {
    const seeded = await seed();
    linkTo(seeded.outputRoot, seeded.elsewhere);
    for (const args of [["--dry-run"], []]) {
      const { code, body } = await seeded.erase(...args);
      expect(code).toBe(1);
      expect(body["refusal"]).toMatchObject({ code: "MEMORY_ERASE_STORE" });
      expect(JSON.stringify(body)).toContain("chat-sessions.v2/tool-output is a symbolic link");
      expect(JSON.stringify(body)).not.toContain(seeded.dir);
    }
    expect(existsSync(seeded.kept)).toBe(true);
    expect(existsSync(seeded.recordFile)).toBe(true);
  });

  it("removes a linked session folder without following it", async () => {
    const seeded = await seed();
    const sessionFolder = path.dirname(seeded.outputPath);
    linkTo(sessionFolder, path.dirname(seeded.kept));
    expect((await seeded.erase()).code).toBe(0);
    expect(readFileSync(seeded.kept, "utf8")).toBe("not a tool output of this store");
    expect(existsSync(sessionFolder)).toBe(false);
    expect(existsSync(seeded.recordFile)).toBe(false);
  });

  it("removes no file a record names outside a session folder of the store", async () => {
    const seeded = await seed();
    const outputs = path.dirname(seeded.outputPath);
    const nested = path.join(outputs, "nested");
    symlinkSync(path.dirname(seeded.kept), nested);
    const text = readFileSync(seeded.recordFile, "utf8");
    const through = path.join(nested, path.basename(seeded.kept));
    writeFileSync(seeded.recordFile, text.replaceAll(seeded.outputPath, through));
    expect((await seeded.erase()).code).toBe(0);
    expect(existsSync(seeded.kept)).toBe(true);
  });

  it("is not written to, read from, or opened as part of the session store", async () => {
    const seeded = await seed();
    const files = () => readdirSync(seeded.elsewhere, { recursive: true }).length;
    const before = files();
    linkTo(path.dirname(seeded.outputPath), path.dirname(seeded.kept));
    expect(writeToolOutputFile(seeded.outputRoot, "dana-1", "tool-2", "more")).toBeUndefined();
    expect(readToolOutputFile(seeded.outputPath)).toBeUndefined();
    linkTo(seeded.outputRoot, seeded.elsewhere);
    expect(writeToolOutputFile(seeded.outputRoot, "lee-1", "tool-3", "more")).toBeUndefined();
    expect(readToolOutputFile(seeded.outputPath)).toBeUndefined();
    expect(files()).toBe(before);
    const reopened = new ChatSessionStoreV2(seeded.sessions, { notify: () => undefined });
    await expect(reopened.list()).rejects.toThrow("tool-output is a symbolic link");
  });

  it("names the saved output files in the dry run, exactly those the erase then removes", async () => {
    const seeded = await seed();
    const dry = await seeded.erase("--dry-run");
    const file = path.relative(path.dirname(seeded.outputRoot), seeded.outputPath);
    expect(dry.body["sessions"]).toMatchObject([{ sessionId: "dana-1", savedOutputs: [file] }]);
    expect(existsSync(seeded.outputPath)).toBe(true);
    expect((await seeded.erase()).code).toBe(0);
    expect(existsSync(seeded.outputPath)).toBe(false);
  });
});
