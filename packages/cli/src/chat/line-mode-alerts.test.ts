import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { requestChatConfirmationOutcome } from "./approval-gate.js";
import { createNotifyRouter, memoryNotifySettingsStore } from "./notify-sinks.js";
import { workspaceScheduledTaskStore } from "./scheduler-store.js";
import { notifyTerminal } from "./tui/notify.js";
import type { ChatCommandIo } from "./types.js";

const BEL = String.fromCharCode(7);
const ESC = String.fromCharCode(27);
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

class LineAlertsFixtureProvider implements ModelProvider {
  readonly id = "fixture:line-alerts";
  private readonly issued = new Set<string>();

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const hasToolResult = request.messages.some((m) => m.role === "tool");
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
    const userText = typeof lastUser?.content === "string" ? lastUser.content : "";
    if (!hasToolResult && userText.includes("update note.txt") && !this.issued.has("file_write")) {
      this.issued.add("file_write");
      const call: ToolCall = {
        id: "call-wire-write",
        name: "file_write",
        arguments: { path: "note.txt", content: "updated\n" } as ToolCall["arguments"],
      };
      return { content: "", toolCalls: [call] };
    }
    return { content: "done" };
  }
}

describe("line/headless completion alerts (routing, sanitization, and approvals-only bell)", () => {
  it("routes approval, lane-settled, merge-pending, and schedule-fired events while reserving BEL for approvals only", () => {
    const writes: string[] = [];
    const store = memoryNotifySettingsStore({ events: {} });
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      env: {},
      writeTerminal: (decision) => notifyTerminal(decision, (seq) => writes.push(seq)),
    });

    const approval = router({ kind: "approval", command: "rm -rf ./tmp" });
    const settled = router({
      kind: "lane-settled",
      laneId: "bg-1",
      status: "done",
      task: "index repo",
    });
    const mergePending = router({ kind: "merge-pending", taskId: "bg-1" });
    const scheduled = router({
      kind: "schedule-fired",
      taskId: "sch-1",
      prompt: "check build status",
    });
    const finished = router({
      kind: "turn-complete",
      elapsedMs: 12_000,
      toolCalls: 1,
      replyPreview: "Done.",
    });

    expect(approval?.bell).toBe(true);
    expect(settled?.bell).toBe(false);
    expect(mergePending?.bell).toBe(false);
    expect(scheduled?.bell).toBe(false);
    expect(finished?.bell).toBe(false);

    expect(writes).toHaveLength(5);
    // Approvals include OSC-9 + OSC-0 title + trailing BEL.
    expect(writes[0]).toContain(`${ESC}]9;`);
    expect(writes[0]?.endsWith(`${BEL}${BEL}`)).toBe(true);
    // Non-approval alerts emit OSC-9 (+ title) without an audible trailing BEL.
    for (const seq of writes.slice(1)) {
      expect(seq).toContain(`${ESC}]9;`);
      expect(seq.endsWith(`${BEL}${BEL}`)).toBe(false);
    }
  });

  it("sanitizes routed payloads before terminal, hook, and Telegram delivery across approval, lane, and schedule events", async () => {
    const syntheticValue = ["sk", "proj", "fixtureValue9876543210abcdef"].join("-");
    const terminalWrites: string[] = [];
    const hookPayloads: string[] = [];
    const telegramBodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      telegramBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const store = memoryNotifySettingsStore({
      events: {},
      notifyCommand: ["fixture-hook"],
      telegramChatId: "424242",
    });
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      env: { TELEGRAM_BOT_TOKEN: "fixture-bot-token" },
      fetchImpl: fetchMock,
      writeTerminal: (decision) => notifyTerminal(decision, (seq) => terminalWrites.push(seq)),
      runHook: (_argv, payloadJson) => hookPayloads.push(payloadJson),
    });

    router({ kind: "approval", command: `API_KEY=${syntheticValue} rm -rf ./build-out` });
    router({
      kind: "lane-settled",
      laneId: "bg-7",
      status: "done",
      task: `API_KEY=${syntheticValue} inspect logs`,
    });
    router({
      kind: "schedule-fired",
      taskId: "sch-7",
      prompt: `API_KEY=${syntheticValue} summarize status`,
    });
    await Promise.resolve();

    expect(terminalWrites).toHaveLength(3);
    expect(hookPayloads).toHaveLength(3);
    expect(telegramBodies).toHaveLength(3);
    for (const out of [...terminalWrites, ...hookPayloads, ...telegramBodies]) {
      expect(out).not.toContain(syntheticValue);
      expect(out).toContain("[redacted]");
    }
  });

  it("fires onApprovalPrompt when requestChatConfirmationOutcome presents an approval prompt", async () => {
    const prompted: string[] = [];
    const io: ChatCommandIo = {
      confirm: vi.fn(async () => true),
      onApprovalPrompt: (req) => prompted.push(req.command),
    };
    const outcome = await requestChatConfirmationOutcome(io, false, {
      command: "git push --force",
      risk: "high",
    });
    expect(outcome.approved).toBe(true);
    expect(prompted).toEqual(["git push --force"]);
  });

  it("wires chatCommand line mode to emit approval, background lane, and scheduled task alerts", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-line-alerts-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-line-alerts-ws-"));
    tempDirs.push(home, workspace);
    mkdirSync(home, { recursive: true });
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "omega-chat-test@example.com"], {
      cwd: workspace,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Omega Chat Test"], {
      cwd: workspace,
      stdio: "ignore",
    });
    writeFileSync(path.join(workspace, "note.txt"), "before\n", "utf8");
    execFileSync("git", ["add", "note.txt"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: workspace, stdio: "ignore" });

    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: home,
    };
    workspaceScheduledTaskStore(workspace, env).save([
      {
        id: "sch-wire-1",
        prompt: "check nightly build",
        trigger: { kind: "once", at: Date.now() - 10_000 },
        status: "pending",
        createdAt: Date.now() - 20_000,
        fireCount: 0,
      },
    ]);

    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderrWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    let stdoutBuf = "";
    await chatCommand(["--model", "fixture-line-alerts", "--session", "x-line-alerts"], {
      stdout: {
        write: (chunk: string) => {
          stdoutBuf += chunk;
          return true;
        },
      },
      isTty: false,
      env,
      provider: new LineAlertsFixtureProvider(),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines(["update note.txt", "/background coder check workspace", "/task bg-1", "/exit"]),
      confirm: async () => true,
    });

    const osc9Writes = stderrWrites.filter((s) => s.includes(`${ESC}]9;`));
    expect(
      osc9Writes.some((s) => s.includes("schedule fired") && !s.endsWith(`${BEL}${BEL}`)),
    ).toBe(true);
    expect(osc9Writes.some((s) => s.includes("approval") && s.endsWith(`${BEL}${BEL}`))).toBe(true);
    expect(osc9Writes.some((s) => s.includes("bg-1") && !s.endsWith(`${BEL}${BEL}`))).toBe(true);
    expect(stdoutBuf).not.toContain(`${ESC}]9;`);
  });
});
