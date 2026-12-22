// The adapter (a saved omega chat session record -> a run list item), the merge by start time, and
// GET /studio/v1/runs?include=chat listing under both omega dev and omega serve (chat-session-runs.ts).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { withStudioToken, type StudioRunListItem, type StudioRunListPage } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { CHAT_SESSION_RECORDS, chatSessionRun, mergeChatSessionRuns } from "./chat-session-runs.js";

const item = (id: string, createdAt: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: "t", status: "succeeded", createdAt, updatedAt: createdAt, lastCheckpointId: null, threadId: null, entryId: null, project: null
});

const servers: StudioServerHandle[] = [];
const dirs: string[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); }
  finally { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); }
});

describe("chat session runs", () => {
  it("reads a record as omega runs list does: id, times and user turns, and nothing of the transcript", () => {
    const run = chatSessionRun({ createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:01:00.000Z", agent: { instructions: "secret words" },
      metadata: { chatSessionId: "chat-1", transcript: [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }] } });
    expect(run).toEqual({ ...item("chat-1", "2026-11-20T10:00:00.000Z"), workflowId: "omega-chat", traceId: "", updatedAt: "2026-11-20T10:01:00.000Z",
      chatSession: { kind: "chat", source: "cli", turns: 2, command: "omega chat --session chat-1" } });
    expect(JSON.stringify(run)).not.toMatch(/q1|a1|secret/);
    expect(chatSessionRun({ createdAt: "x", updatedAt: "2026-11-20T10:01:00.000Z", metadata: { chatSessionId: "chat-1" } })).toBeUndefined();
    expect(chatSessionRun({ createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:01:00.000Z", metadata: { chatSessionId: "bad id" } })).toBeUndefined();
  });

  it("puts each session among the runs by start time, newest first, keeping the runs' own order", () => {
    const runs = [item("r3", "2026-11-23T00:00:00.000Z"), item("r1", "2026-11-21T00:00:00.000Z")];
    const sessions = [item("c4", "2026-11-24T00:00:00.000Z"), item("c2", "2026-11-22T00:00:00.000Z"), item("c0", "2026-11-20T00:00:00.000Z")];
    expect(mergeChatSessionRuns(runs, sessions).map((run) => run.id)).toEqual(["c4", "r3", "c2", "r1", "c0"]);
    expect(mergeChatSessionRuns(runs, []).map((run) => run.id)).toEqual(["r3", "r1"]);
  });

  it("lists saved omega chat sessions under omega dev (read-only, without leaking transcript text)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "studio-dev-chat-runs-"));
    dirs.push(dir);
    await mkdir(path.join(dir, CHAT_SESSION_RECORDS), { recursive: true });
    await writeFile(
      path.join(dir, CHAT_SESSION_RECORDS, "session-dev.json"),
      JSON.stringify({
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:05:00.000Z",
        agent: { instructions: "private instructions" },
        metadata: {
          chatSessionId: "chat-dev-1",
          transcript: [
            { role: "user", content: "secret prompt text" },
            { role: "assistant", content: "secret reply text" }
          ]
        }
      }),
      "utf8"
    );

    const project: StudioProject = { name: "dev-chat-project", root: dir, source: "manifest", entries: [], secretValues: [] };
    const server = await startStudioServer({ project, store: new InMemoryWorkflowRunStore(), identity: { mode: "dev" } });
    servers.push(server);

    const withChatRes = await fetch(`${server.url}/studio/v1/runs?include=chat`, withStudioToken(server.token));
    expect(withChatRes.status).toBe(200);
    const bodyText = await withChatRes.text();
    expect(bodyText).not.toMatch(/secret prompt|secret reply|private instructions/);
    const withChat = JSON.parse(bodyText) as StudioRunListPage;
    expect(withChat.runs).toEqual([
      expect.objectContaining({
        id: "chat-dev-1",
        workflowId: "omega-chat",
        status: "succeeded",
        chatSession: { kind: "chat", source: "cli", turns: 1, command: "omega chat --session chat-dev-1" }
      })
    ]);

    // Without include=chat, the run list stays unchanged.
    const plainRes = await fetch(`${server.url}/studio/v1/runs`, withStudioToken(server.token));
    expect(plainRes.status).toBe(200);
    expect((await plainRes.json() as StudioRunListPage).runs).toEqual([]);

    // Incompatible status filter omits sessions.
    const runningRes = await fetch(`${server.url}/studio/v1/runs?include=chat&status=running`, withStudioToken(server.token));
    expect(runningRes.status).toBe(200);
    expect((await runningRes.json() as StudioRunListPage).runs).toEqual([]);
  });
});
