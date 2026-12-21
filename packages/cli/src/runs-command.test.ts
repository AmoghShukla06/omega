import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDurableRunStore, type AgentSpec, type DurableRunPatch } from "@omega/core";
import { runsCommand } from "./runs-command.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { shortRunId } from "./runs-list-table.js";

// doc:524: listing, pausing, resuming and cancelling durable runs was SDK-only; the CLI could only
// queue (`omega run --durable --queued`) and drain (`omega worker`).

const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function storeWithRuns(): Promise<{ file: string; queued: string; done: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-cli-"));
  dirs.push(dir);
  const file = path.join(dir, "runs.json");
  const store = new FileDurableRunStore(file);
  const queued = await store.create({ agent, input: { input: "first" }, status: "queued" });
  const done = await store.create({ agent, input: { input: "second" }, status: "queued" });
  await store.update(done.id, { status: "succeeded" });
  return { file, queued: queued.id, done: done.id };
}

function capture() {
  let text = "";
  return { io: { stdout: (chunk: string) => { text += chunk; } }, text: () => text };
}

async function status(file: string, id: string): Promise<string | undefined> {
  return (await new FileDurableRunStore(file).get(id))?.status;
}

describe("omega runs", () => {
  it("lists runs, filters by status, and gets one", async () => {
    const { file, queued, done } = await storeWithRuns();
    const all = capture();
    expect(await runsCommand(["list", "--run-store", file, "--json"], all.io)).toBe(0);
    expect((JSON.parse(all.text()) as { runs: { id: string }[] }).runs.map((r) => r.id).sort()).toEqual([queued, done].sort());
    const finished = capture();
    await runsCommand(["list", "--run-store", file, "--status", "succeeded"], finished.io);
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(finished.text()).toContain(shortRunId(done));
    expect(finished.text()).not.toContain(shortRunId(queued));
    const one = capture();
    expect(await runsCommand(["get", queued, "--run-store", file, "--json"], one.io)).toBe(0);
    expect(JSON.parse(one.text()).run).toMatchObject({ id: queued, status: "queued" });
    expect(await runsCommand(["get", "run_missing", "--run-store", file], capture().io)).toBe(1);
  });

  it("exports filtered CSV with safe quoting and keeps JSONL as the default", async () => {
    const { file, done } = await storeWithRuns();
    await new FileDurableRunStore(file).update(done, { error: "=1+1, two" });
    const csv = capture();
    expect(await runsCommand(["export", "--run-store", file, "--format", "csv", "--error"], csv.io)).toBe(0);
    const lines = csv.text().trimEnd().split("\r\n");
    expect(lines[0]).toBe("source,id,status,agent_id,agent_name,model,session_id,trace_id,created_at,updated_at,started_at,ended_at,error,input,output,metadata");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(",succeeded,desk,Desk,echo,");
    expect(lines[1]).toContain("\"'=1+1, two\"");

    const jsonl = capture();
    expect(await runsCommand(["export", "--run-store", file], jsonl.io)).toBe(0);
    expect(JSON.parse(jsonl.text().trim().split("\n")[0]!).status).toBeDefined();
  });

  it("exports chat session records when requested", async () => {
    const { file } = await storeWithRuns();
    const store = new ChatSessionStoreV2(path.join(path.dirname(file), "chat-sessions.json"), { notify: () => undefined });
    await store.create({ agent, input: { input: "hello" }, metadata: { chatSessionId: "chat-one", chatSessionProtocol: "omega-chat-session-transcript/v0" } });
    const csv = capture();
    expect(await runsCommand(["export", "--run-store", file, "--chat", "--format", "csv"], csv.io)).toBe(0);
    expect(csv.text()).toContain("chat-one");
  });

  it("pauses, re-queues and cancels a run, and refuses a transition its status does not allow", async () => {
    const { file, queued, done } = await storeWithRuns();
    const paused = capture();
    expect(await runsCommand(["pause", queued, "--reason", "hold for review", "--run-store", file], paused.io)).toBe(0);
    expect(paused.text()).toContain("paused:");
    expect(await status(file, queued)).toBe("paused");
    expect(await runsCommand(["resume", queued, "--run-store", file], capture().io)).toBe(0);
    expect(await status(file, queued)).toBe("queued"); // back in the queue; nothing ran here
    expect(await runsCommand(["cancel", queued, "--run-store", file], capture().io)).toBe(0);
    expect(await status(file, queued)).toBe("cancelled");

    const refused = capture();
    expect(await runsCommand(["resume", done, "--run-store", file], refused.io)).toBe(1);
    expect(refused.text()).toContain("is succeeded and cannot be resumed");
    expect(await runsCommand(["pause", done, "--run-store", file], capture().io)).toBe(1);
  });

  it("pause of a running run records a step-boundary request and leaves it running", async () => {
    const { file, queued } = await storeWithRuns();
    await new FileDurableRunStore(file).update(queued, { status: "running", startedAt: "2026-01-01T00:00:00.000Z" });
    const requested = capture();
    expect(await runsCommand(["pause", queued, "--reason", "hold", "--run-store", file], requested.io)).toBe(0);
    expect(requested.text()).toContain("pause requested:");
    expect(requested.text()).not.toContain("paused:");
    expect(await status(file, queued)).toBe("running");
  });

  it("pause that lands after the run finished is reported as not applied, never as paused", async () => {
    const { file, queued } = await storeWithRuns();
    // The run finishes between pause()'s read (running) and its request write: the write lands on a succeeded run.
    const original = FileDurableRunStore.prototype.update;
    let raced = 0;
    const spy = vi.spyOn(FileDurableRunStore.prototype, "update").mockImplementation(async function (this: FileDurableRunStore, id: string, patch: DurableRunPatch) {
      if (patch.metadata !== undefined && Object.prototype.hasOwnProperty.call(patch.metadata, "pauseRequest")) {
        raced += 1;
        await original.call(this, id, { status: "succeeded" });
      }
      return original.call(this, id, patch);
    });
    try {
      for (const json of [false, true]) {
        await original.call(new FileDurableRunStore(file), queued, { status: "running", startedAt: "2026-01-01T00:00:00.000Z" });
        const late = capture();
        const code = await runsCommand(["pause", queued, "--run-store", file, ...(json ? ["--json"] : [])], late.io);
        expect(await status(file, queued)).toBe("succeeded");
        expect(code).toBe(1);
        expect(late.text()).not.toContain("paused:");
        expect(late.text()).not.toContain("pause requested:");
        if (!json) expect(late.text()).toContain("pause not applied:");
      }
      expect(raced).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("usage errors exit 2", async () => {
    const { file } = await storeWithRuns();
    expect(await runsCommand(["pause", "--run-store", file], capture().io)).toBe(2);
    expect(await runsCommand(["list", "--status", "done", "--run-store", file], capture().io)).toBe(2);
    expect(await runsCommand(["frobnicate"], capture().io)).toBe(2);
    const help = capture();
    expect(await runsCommand(["--help"], help.io)).toBe(0);
    expect(help.text()).toContain("omega runs list");
  });

  it("is dispatched by the CLI as `omega runs`", { timeout: 120_000 }, async () => {
    const { file, queued } = await storeWithRuns();
    let text = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      text += chunk.toString();
      return true;
    });
    const previous = process.exitCode;
    try {
      const { main } = await import("./cli-main.js");
      await main(["runs", "get", queued, "--run-store", file, "--json"]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      write.mockRestore();
      process.exitCode = previous;
    }
    expect(JSON.parse(text).run.id).toBe(queued);
  });
});

describe("omega runs list in a folder where only omega chat ran", () => {
  async function chatFolder(withSessions: boolean): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-chat-"));
    dirs.push(dir);
    if (withSessions) await mkdir(path.join(dir, ".omega", "chat-sessions.v2", "records"), { recursive: true });
    return path.join(dir, ".omega", "runs.json");
  }
  function streams() {
    let stdout = "", stderr = "";
    return { io: { stdout: (chunk: string) => { stdout += chunk; }, stderr: (chunk: string) => { stderr += chunk; } }, out: () => stdout, err: () => stderr };
  }

  it("says where chat sessions are and how to reopen one, on stderr", async () => {
    const file = await chatFolder(true);
    const seen = streams();
    expect(await runsCommand(["list", "--run-store", file], seen.io)).toBe(0);
    expect(seen.out()).toBe(`(no durable runs in ${file})\n`);
    expect(seen.err()).toContain("chat-sessions.v2");
    expect(seen.err()).toContain("omega chat --continue");
    expect(seen.err()).toContain("omega run --durable");
  });

  async function saveChatSession(file: string, sessionId: string, userTurns: number): Promise<void> {
    const store = new ChatSessionStoreV2(path.join(path.dirname(file), "chat-sessions.json"), { notify: () => undefined });
    const transcript = Array.from({ length: userTurns }, (_, i) => [
      { role: "user", content: `question ${i + 1}` },
      { role: "assistant", content: `answer ${i + 1}` }
    ]).flat();
    await store.create({
      agent,
      input: { input: "", sessionId, workspaceId: "project" },
      metadata: { chatSessionId: sessionId, transcript, chatSessionProtocol: "omega-chat-session-transcript/v0", projectId: "project" }
    });
  }

  it("lists the saved chat sessions on stdout, each with the command that reopens it", async () => {
    const file = await chatFolder(false);
    await saveChatSession(file, "chat-walk-one", 1);
    await saveChatSession(file, "chat-walk-two", 2);
    const seen = streams();
    expect(await runsCommand(["list", "--run-store", file], seen.io)).toBe(0);
    const lines = seen.out().trimEnd().split("\n");
    expect(lines[0]).toBe(`(no durable runs in ${file})`);
    expect(lines[1]).toContain(`chat-sessions.v2${path.sep}`);
    const rows = lines.filter((text) => text.includes("open: omega chat --session"));
    expect(rows).toHaveLength(2);
    expect(rows.find((text) => text.startsWith("chat-walk-one  saved  1 turn  started "))).toMatch(/  open: omega chat --session chat-walk-one$/);
    expect(rows.find((text) => text.startsWith("chat-walk-two  saved  2 turns  started "))).toMatch(/  open: omega chat --session chat-walk-two$/);
    // The rows take the place of the stderr hint.
    expect(seen.err()).toBe("");
  });

  it("names the folder's trace file beside the chat rows, with the commands that open a trace", async () => {
    const file = await chatFolder(false);
    await saveChatSession(file, "chat-walk-one", 1);
    await writeFile(path.join(path.dirname(file), "trace.json"), "[]\n");
    const seen = streams();
    expect(await runsCommand(["list", "--run-store", file], seen.io)).toBe(0);
    expect(seen.out()).toContain(`omega trace list --trace-file ${path.join(path.dirname(file), "trace.json")}`);
    expect(seen.out()).toContain("omega trace get <traceId>");
  });

  it("lists chat rows after the durable runs, and leaves --json and a filtered list as they are", async () => {
    const { file, queued, done } = await storeWithRuns();
    await saveChatSession(file, "chat-walk-one", 1);
    const plain = streams();
    expect(await runsCommand(["list", "--run-store", file], plain.io)).toBe(0);
    const lines = plain.out().trimEnd().split("\n");
    // Agents QC step 5 ("`omega runs list` rows wrap and show no status or cost"): a list row is a table row with a short id (RED: runs-list-table.test.ts).
    expect(lines.slice(1, 3).every((text) => text.startsWith(shortRunId(queued)) || text.startsWith(shortRunId(done)))).toBe(true);
    expect(lines.some((text) => text.startsWith("chat-walk-one  saved  1 turn"))).toBe(true);
    const json = streams();
    expect(await runsCommand(["list", "--run-store", file, "--json"], json.io)).toBe(0);
    expect(json.out()).not.toContain("chat-walk-one");
    const filtered = streams();
    expect(await runsCommand(["list", "--run-store", file, "--status", "queued"], filtered.io)).toBe(0);
    expect(filtered.out()).not.toContain("chat-walk-one");
  });

  it("adds nothing to --json output, to a filtered list or to a folder without chat sessions", async () => {
    const json = streams();
    expect(await runsCommand(["list", "--run-store", await chatFolder(true), "--json"], json.io)).toBe(0);
    expect(json.err()).toBe("");
    const plain = streams();
    expect(await runsCommand(["list", "--run-store", await chatFolder(false)], plain.io)).toBe(0);
    expect(plain.err()).toBe("");
    const filtered = streams();
    expect(await runsCommand(["list", "--run-store", await chatFolder(true), "--status", "failed"], filtered.io)).toBe(0);
    expect(filtered.err()).toBe("");
  });
});

