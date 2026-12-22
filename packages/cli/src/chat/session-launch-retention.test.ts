import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, DurableRunRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { restoreTranscript } from "./session-controls.js";
import { createChatSessionRuntime } from "./session-runtime.js";
import { createSessionsSlashCommand } from "./sessions-surface.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PROJECT = "project-a";
const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};

let workspaceRoot: string;
let storePath: string;

beforeEach(async () => {
  workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-session-launch-"));
  storePath = path.join(workspaceRoot, ".omega", "chat-sessions.json");
});

afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

function saved(id: string, ageDays: number, text = id): DurableRunRecord {
  const at = new Date(Date.now() - ageDays * DAY_MS).toISOString();
  return {
    id: `run-${id}`,
    agent,
    input: { input: "", sessionId: id, workspaceId: PROJECT },
    status: "running",
    sessionId: id,
    traceId: `trace-${id}`,
    createdAt: at,
    updatedAt: at,
    checkpoints: [],
    metadata: {
      chatSessionId: id,
      projectId: PROJECT,
      transcript: [
        { role: "user", content: text },
        { role: "assistant", content: "Done." },
      ],
    },
  } as unknown as DurableRunRecord;
}

/** Write the store an earlier release left: one file holding every session. */
async function seed(records: readonly DurableRunRecord[]): Promise<void> {
  await mkdir(path.dirname(storePath), { recursive: true });
  await writeFile(storePath, JSON.stringify(records));
}

function launch(sessionId: string, env: Record<string, string> = {}) {
  return createChatSessionRuntime({
    args: ["--session", sessionId, "--project", PROJECT, "--session-store", storePath],
    workspaceRoot,
    io: { env },
    agent,
    rsiEnabled: false,
  });
}

const recordsDir = (): string => path.join(path.dirname(storePath), "chat-sessions.v2", "records");

/** The saved sessions that are on disk now, by session id. */
async function onDisk(): Promise<string[]> {
  const files = (await readdir(recordsDir())).filter((name) => name.endsWith(".json"));
  const ids = await Promise.all(
    files.map(async (file) => {
      const record = JSON.parse(await readFile(path.join(recordsDir(), file), "utf8")) as {
        metadata: { chatSessionId: string };
      };
      return record.metadata.chatSessionId;
    }),
  );
  return ids.sort();
}

async function legacyRows(): Promise<number> {
  return (JSON.parse(await readFile(storePath, "utf8")) as unknown[]).length;
}

describe("saved sessions at launch", () => {
  it("removes nothing when no limit is set: 150 sessions, some over 90 days old, over 50 MiB", async () => {
    const text = "x".repeat(400 * 1024);
    const records = Array.from({ length: 150 }, (_, index) =>
      saved(`s-${String(index).padStart(3, "0")}`, index + 1, text),
    );
    await seed(records);
    expect((await readFile(storePath)).byteLength).toBeGreaterThan(50 * 1024 * 1024);

    const first = await launch("fresh");

    expect(await onDisk()).toHaveLength(151);
    expect(await legacyRows()).toBe(150);
    expect(first.retentionNotice).toBeUndefined();

    await launch("fresh-2");
    expect(await onDisk()).toHaveLength(152);
  }, 120_000);

  it("applies each limit the user set alone, and says what it removed", async () => {
    const records = [saved("old", 200, "x".repeat(20_000)), saved("mid", 20), saved("new", 1)];
    const size = (id: string): number =>
      JSON.stringify(records.find((record) => record.id === `run-${id}`)).length;
    const cases = [
      { env: { OMEGA_CHAT_SESSION_MAX_AGE_DAYS: "100" }, kept: ["fresh", "mid", "new"] },
      { env: { OMEGA_CHAT_SESSION_MAX_AGE_DAYS: "10" }, kept: ["fresh", "new"] },
      { env: { OMEGA_CHAT_SESSION_MAX_COUNT: "2" }, kept: ["fresh", "mid", "new"] },
      {
        env: { OMEGA_CHAT_SESSION_MAX_BYTES: String(size("mid") + size("new") + 5_000) },
        kept: ["fresh", "mid", "new"],
      },
    ];
    for (const { env, kept } of cases) {
      await rm(path.dirname(storePath), { recursive: true, force: true });
      await seed(records);
      const runtime = await launch("fresh", env);
      const left = await onDisk();
      expect(left, JSON.stringify(env)).toEqual(kept);
      const count = 4 - left.length;
      expect(runtime.retentionNotice).toBe(
        `Removed ${count} saved session${count === 1 ? "" : "s"} over the limit you set. To keep every session, unset ${Object.keys(env)[0]}.`,
      );
    }
  });

  it("keeps every session when a limit is empty, zero, negative or not a whole number", async () => {
    await seed(Array.from({ length: 120 }, (_, index) => saved(`s-${index}`, index + 1)));
    for (const [index, value] of ["", " ", "0", "-1", "1.5", "ten", "NaN"].entries()) {
      const runtime = await launch(`fresh-${index}`, {
        OMEGA_CHAT_SESSION_MAX_AGE_DAYS: value,
        OMEGA_CHAT_SESSION_MAX_COUNT: value,
        OMEGA_CHAT_SESSION_MAX_BYTES: value,
      });
      expect(runtime.retentionNotice).toBeUndefined();
      expect(await onDisk(), `limit "${value}"`).toHaveLength(121 + index);
    }
  }, 60_000);

  it("never removes the session it resumes, however old, whatever the limits", async () => {
    await seed([saved("ancient", 2_000), saved("older", 1_500), saved("recent", 1)]);

    const unlimited = await launch("ancient");
    expect(restoreTranscript(unlimited.sessionRecord)).toHaveLength(2);
    expect(await onDisk()).toEqual(["ancient", "older", "recent"]);

    const limited = await launch("ancient", {
      OMEGA_CHAT_SESSION_MAX_AGE_DAYS: "1",
      OMEGA_CHAT_SESSION_MAX_COUNT: "1",
      OMEGA_CHAT_SESSION_MAX_BYTES: "1",
    });
    expect(restoreTranscript(limited.sessionRecord)).toHaveLength(2);
    expect(await onDisk()).toEqual(["ancient"]);
  });

  it("does not count sessions without messages, so launches alone never remove a chat", async () => {
    const chats = [saved("chat-1", 30), saved("chat-2", 20), saved("chat-3", 10)];
    await seed(chats);
    const env = {
      OMEGA_CHAT_SESSION_MAX_COUNT: "3",
      OMEGA_CHAT_SESSION_MAX_BYTES: String(JSON.stringify(chats).length + 100),
    };
    for (let index = 0; index < 5; index += 1) await launch(`empty-${index}`, env);
    expect(await onDisk()).toEqual([
      "chat-1",
      "chat-2",
      "chat-3",
      ...Array.from({ length: 5 }, (_, index) => `empty-${index}`),
    ]);

    // The age limit still clears them.
    await rm(path.dirname(storePath), { recursive: true, force: true });
    const old = saved("empty-old", 200);
    await seed([{ ...old, metadata: { ...old.metadata, transcript: [] } }, ...chats]);
    await launch("fresh", { OMEGA_CHAT_SESSION_MAX_AGE_DAYS: "100" });
    expect(await onDisk()).toEqual(["chat-1", "chat-2", "chat-3", "fresh"]);
  });

  it("takes 0 as no limit in an explicit /sessions prune too", async () => {
    await seed([
      ...Array.from({ length: 110 }, (_, index) => saved(`s-${index}`, 1 + index / 100)),
      saved("old", 200),
    ]);
    const runtime = await launch("fresh");
    const prune = (env: Record<string, string>) =>
      createSessionsSlashCommand({
        io: { stdout: { write: () => true } },
        json: false,
        projectId: PROJECT,
        sessionId: runtime.sessionId,
        listSessions: () => runtime.sessionStore.list(),
        sessionStore: runtime.sessionStore,
        env,
      }).run("/sessions prune", undefined as never);

    await prune({
      OMEGA_CHAT_SESSION_MAX_AGE_DAYS: "0",
      OMEGA_CHAT_SESSION_MAX_COUNT: "0",
      OMEGA_CHAT_SESSION_MAX_BYTES: "0",
    });
    expect(await onDisk()).toHaveLength(112);

    // Only the limit set to 0 is off: the built-in age limit still applies.
    await prune({ OMEGA_CHAT_SESSION_MAX_COUNT: "0" });
    expect(await onDisk()).toHaveLength(111);
    expect(await onDisk()).not.toContain("old");
  }, 60_000);

  it("leaves the built-in limits to an explicit /sessions prune", async () => {
    await seed([
      ...Array.from({ length: 110 }, (_, index) => saved(`s-${index}`, 1 + index / 100)),
      saved("old", 200),
    ]);
    const runtime = await launch("fresh");
    expect(await onDisk()).toHaveLength(112);

    let output = "";
    const command = createSessionsSlashCommand({
      io: {
        stdout: {
          write: (chunk: string) => {
            output += chunk;
            return true;
          },
        },
      },
      json: false,
      projectId: PROJECT,
      sessionId: runtime.sessionId,
      listSessions: () => runtime.sessionStore.list(),
      sessionStore: runtime.sessionStore,
      env: {},
    });
    await command.run("/sessions prune --dry-run", undefined as never);
    expect(await onDisk()).toHaveLength(112);
    await command.run("/sessions prune", undefined as never);
    const left = await onDisk();
    expect(output).toContain(`Removed ${112 - left.length} session records.`);
    expect(left).toContain("fresh");
    expect(left).not.toContain("old");
    expect(left).toHaveLength(101);
  }, 60_000);
});
