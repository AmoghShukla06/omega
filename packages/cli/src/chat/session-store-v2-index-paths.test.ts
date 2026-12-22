// The v2 session index is derived data under `<workspace>/.omega/`, which a repository can ship. A record file name it
// gives is read only as a plain name inside `records/`: one that leads elsewhere is never opened, renamed or quarantined.
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSpec } from "@omega/core";
import {
  CHAT_SESSION_INDEX_PROTOCOL,
  ChatSessionStoreV2,
  chatSessionStoreV2Root,
} from "./session-store-v2.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};
let dir: string;
let legacyPath: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-session-index-paths-"));
  legacyPath = path.join(dir, ".omega", "chat-sessions.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function tamperIndex(entries: readonly Record<string, string>[]): Promise<void> {
  const at = new Date().toISOString();
  await writeFile(
    path.join(chatSessionStoreV2Root(legacyPath), "index.json"),
    JSON.stringify({
      protocol: CHAT_SESSION_INDEX_PROTOCOL,
      updatedAt: at,
      entries: entries.map((entry) => ({ id: "planted", createdAt: at, updatedAt: at, ...entry })),
    }),
  );
}

describe("chat session store v2 index file names", () => {
  it.each([
    ["a parent path", "../../../decoy.txt"],
    ["an absolute path", ""],
    ["a backslash path", "..\\..\\..\\decoy.txt"],
  ])("never touches a file outside the store named by %s", async (_name, planted) => {
    const store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
    await store.list();
    const decoy = path.join(dir, "decoy.txt");
    await writeFile(decoy, "not a record\n");
    await tamperIndex([{ file: planted === "" ? decoy : planted, chatSessionId: "predicted-id" }]);
    expect(await store.findBySessionId("predicted-id")).toBeUndefined();
    expect(await readFile(decoy, "utf8")).toBe("not a record\n");
    expect((await readdir(dir)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("rebuilds an index that names a file elsewhere and still finds the real record", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-real" },
      metadata: { chatSessionId: "sess-real" },
    });
    await tamperIndex([{ file: "../../../decoy.txt", chatSessionId: "sess-real" }]);
    expect((await store.findBySessionId("sess-real"))?.id).toBe(record.id);
  });
});

describe("chat session store v2 folders that are symbolic links", () => {
  it.each([["records"], ["store"]])(
    "refuses a store whose %s folder links elsewhere, and reads, renames and chmods nothing there",
    async (which) => {
      await new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).list();
      const root = chatSessionStoreV2Root(legacyPath);
      const outside = path.join(dir, "outside");
      const victims = which === "records" ? outside : path.join(outside, "records");
      await mkdir(victims, { recursive: true });
      await chmod(victims, 0o755);
      await writeFile(path.join(victims, "settings.json"), '{"theme":"dark"}\n');
      const linked = which === "records" ? path.join(root, "records") : root;
      await rm(linked, { recursive: true, force: true });
      await symlink(outside, linked);
      const refusals = await Promise.all(
        [
          new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).list(),
          new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).findBySessionId(
            "predicted-id",
          ),
        ].map((attempt) =>
          attempt.then(
            () => "",
            (error: Error) => error.message,
          ),
        ),
      );
      for (const message of refusals) {
        expect(message).toMatch(/symbolic link/);
        // An error message reaches crash reports: it names the folder in `.omega`, never a local path.
        expect(message).not.toContain(dir);
      }
      expect(await readdir(victims)).toEqual(["settings.json"]);
      expect(await readFile(path.join(victims, "settings.json"), "utf8")).toBe(
        '{"theme":"dark"}\n',
      );
      expect((await stat(victims)).mode & 0o777).toBe(0o755);
    },
  );
});
