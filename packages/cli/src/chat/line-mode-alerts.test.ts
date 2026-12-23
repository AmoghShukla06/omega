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
  vi.unstubAllEnvs();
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
  readonly supports = ["text"] as const;
  private readonly issued = new Set<string>();

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const hasToolResult = request.messages.some((m) => m.role === "tool");
    const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
    const userText = typeof lastUser?.content === "string" ? lastUser.content : "";
    if (!hasToolResult && userText.includes("clean build-out") && !this.issued.has("shell")) {
      this.issued.add("shell");
      const call: ToolCall = {
        id: "call-wire-shell",
        name: "shell",
        arguments: { command: "rm -rf ./build-out" } as ToolCall["arguments"],
      };
      return { content: "", toolCalls: [call] };
    }
    if (!hasToolResult && userText.includes("check workspace") && !this.issued.has("file_write")) {
      this.issued.add("file_write");
      const call: ToolCall = {
        id: "call-wire-write",
        name: "file_write",
        arguments: { path: "note.txt", content: "after\n" } as ToolCall["arguments"],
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

  it("sanitizes shaped, hidden-char, saved, environment, and tool-embedded values across all alert kinds and sinks", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-notify-sanitize-"));
    tempDirs.push(home);

    const shapedValue = ["sk", "proj", "fixtureValue9876543210abcdef"].join("-");
    const splitWithBidi = `sk-pr\u200Foj-${"fixtureValue9876543210abcdef"}`;
    const splitWithZwsp = `sk-pr\u200Boj-${"fixtureValue9876543210abcdef"}`;
    const splitWithSoftHyphen = `sk-pr\u00ADoj-${"fixtureValue9876543210abcdef"}`;
    const splitWithAnsi = `sk-pr${ESC}[31moj-${"fixtureValue9876543210abcdef"}${ESC}[0m`;
    const savedValue = ["tulip", "harbor", "seventeen", "lamps"].join("-");
    const savedSplitWithZwsp = ["tulip", "har\u200Bbor", "seventeen", "lamps"].join("-");
    const envValue = ["Zq7rTnWv", "3kLpXy82", "MdHs"].join("");
    const mcpToolName = `mcp__${shapedValue}__run`;

    writeFileSync(
      path.join(home, "connect.json"),
      JSON.stringify({
        version: 1,
        tosAcknowledged: true,
        credentials: {
          cohere: {
            authMode: "apiKey",
            secret: savedValue,
          },
        },
      }),
      "utf8",
    );
    vi.stubEnv("OMEGA_HOME", home);
    vi.stubEnv("COHERE_API_KEY", envValue);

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

    router({
      kind: "approval",
      command: `echo ${splitWithBidi} ${splitWithZwsp} ${splitWithSoftHyphen} ${splitWithAnsi} && rm -rf ./out`,
    });
    router({
      kind: "approval",
      command: `${mcpToolName} ${savedValue} ${savedSplitWithZwsp} ${envValue}`,
    });
    router({
      kind: "lane-settled",
      laneId: "bg-7",
      status: "done",
      task: `${savedValue} ${envValue} ${mcpToolName} \u202E\u009Bstatus`,
    });
    router({
      kind: "schedule-fired",
      taskId: "sch-7",
      prompt: `${savedValue} ${envValue} ${splitWithBidi} \u202E\u009Bcheck`,
    });
    router({
      kind: "turn-complete",
      elapsedMs: 12_000,
      toolCalls: 1,
      replyPreview: `Completed with ${shapedValue} and ${savedValue}`,
    });
    router({
      kind: "turn-failed",
      elapsedMs: 12_000,
      toolCalls: 1,
      headline: `Failed near ${shapedValue} and ${envValue}`,
    });
    await Promise.resolve();

    expect(terminalWrites).toHaveLength(6);
    expect(hookPayloads).toHaveLength(6);
    expect(telegramBodies).toHaveLength(6);

    for (const out of [...terminalWrites, ...hookPayloads, ...telegramBodies]) {
      expect(out).not.toContain(shapedValue);
      expect(out).not.toContain(splitWithZwsp);
      expect(out).not.toContain(splitWithSoftHyphen);
      expect(out).not.toContain(savedValue);
      expect(out).not.toContain(savedSplitWithZwsp);
      expect(out).not.toContain(envValue);
    }
    for (const payload of hookPayloads) {
      expect(payload).not.toMatch(/[\u0080-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
    }

    const joinedEmoji = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const keptEmoji = router({
      kind: "approval",
      command: `open 01J8ZQ4T9WXYZ3N5K7M2P6R8AB ${joinedEmoji}`,
    });
    expect(keptEmoji?.message).toContain(joinedEmoji);
    expect(keptEmoji?.message).toContain("01J8ZQ4T9WXYZ3N5K7M2P6R8AB");
    const keptIdent = router({
      kind: "approval",
      command: "inspect getUserAuthenticationTokenFromRequestHeader2",
    });
    expect(keptIdent?.message).toContain("getUserAuthenticationTokenFromRequestHeader2");

    // Late invisible-character splits and Default_Ignorable_Code_Point chars outside zero-width range
    const lateKeySplit = ["sk", "proj", "FAKE01234\u200B56789abcdefFAKE"].join("-");
    const lateBearerSplit = ["Authorization: Bearer", "a\u200BbcDEF123456ghiJKL789"].join(" ");
    const fillerSplit = `sk-pr\u034Foj-${"fixtureValue9876543210abcdef"}`;
    const lateResult = router({ kind: "approval", command: `echo ${lateKeySplit}` });
    expect(lateResult?.message).not.toContain("56789abcdefFAKE");
    const bearerResult = router({ kind: "approval", command: lateBearerSplit });
    expect(bearerResult?.message).not.toContain("bcDEF123456ghiJKL789");
    const fillerResult = router({ kind: "approval", command: `echo ${fillerSplit}` });
    expect(fillerResult?.message).not.toContain("fixtureValue9876543210abcdef");

    // Shell operators and commands immediately following a redacted token + invisible char stay visible
    const shellAfterRedacted = router({
      kind: "approval",
      command: "echo [redacted]\uFE0F;rm -rf x",
    });
    expect(shellAfterRedacted?.message).toContain(";rm");

    // Short trailing job ids stay readable when TELEGRAM_BOT_TOKEN starts with digits,
    // while a truncated 3+ char prefix of a known key at the end is still masked
    vi.stubEnv("TELEGRAM_BOT_TOKEN", ["1234567890", "syntheticBotTokenFixtureValue"].join(":"));
    const bgMerge = router({ kind: "merge-pending", taskId: "bg-1" });
    expect(bgMerge?.message).toContain("bg-1");
    const sleepOne = router({ kind: "approval", command: "sleep 1" });
    expect(sleepOne?.message).toContain("sleep 1");
    const truncatedKeyPrefix = router({ kind: "approval", command: "echo 1234" });
    expect(truncatedKeyPrefix?.message).not.toContain("1234");
    expect(truncatedKeyPrefix?.message).toContain("[redacted]");
  });

  it("fires onApprovalPrompt for both io.confirm and interactive line-mode terminal prompts", async () => {
    const confirmPrompted: string[] = [];
    const confirmIo: ChatCommandIo = {
      confirm: vi.fn(async () => true),
      onApprovalPrompt: (req) => confirmPrompted.push(req.command),
    };
    const confirmOutcome = await requestChatConfirmationOutcome(confirmIo, false, {
      command: "git push --force",
      risk: "high",
    });
    expect(confirmOutcome.approved).toBe(true);
    expect(confirmPrompted).toEqual(["git push --force"]);

    const terminalPrompted: string[] = [];
    let rendered = "";
    const lineIo: ChatCommandIo = {
      stdout: {
        write: (chunk: string) => {
          rendered += chunk;
          return true;
        },
      },
      stdin: lines(["o"]),
      stdinIsTty: true,
      onApprovalPrompt: (req) => terminalPrompted.push(req.command),
    };
    const lineOutcome = await requestChatConfirmationOutcome(lineIo, true, {
      command: "rm -rf ./build-out",
      risk: "high",
    });
    expect(lineOutcome.approved).toBe(true);
    expect(terminalPrompted).toEqual(["rm -rf ./build-out"]);
    expect(rendered).toContain("rm -rf ./build-out");
  });

  it("wires chatCommand line mode to emit schedule, approval, background lane, and merge-pending alerts", async () => {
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
      stdin: lines(["clean build-out", "/background coder check workspace", "/task bg-1", "/exit"]),
      confirm: async () => true,
    });

    const osc9Writes = stderrWrites.filter((s) => s.includes(`${ESC}]9;`));
    expect(
      osc9Writes.some((s) => s.includes("schedule fired") && !s.endsWith(`${BEL}${BEL}`)),
    ).toBe(true);
    expect(osc9Writes.some((s) => s.includes("approval") && s.endsWith(`${BEL}${BEL}`))).toBe(true);
    expect(
      osc9Writes.some((s) => s.includes("background bg-1") && !s.endsWith(`${BEL}${BEL}`)),
    ).toBe(true);
    expect(osc9Writes.some((s) => s.includes("merge pending") && !s.endsWith(`${BEL}${BEL}`))).toBe(
      true,
    );
    expect(stdoutBuf).not.toContain(`${ESC}]9;`);
  }, 20_000);
});
