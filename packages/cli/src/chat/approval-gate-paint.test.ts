import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import * as activity from "./activity-indicator.js";
import { makeChatApproveTool, requestChatConfirmation } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { withDebugReceiptFilter } from "./debug-receipt-lines.js";
import { handleStreamRender } from "./stream-records.js";
import type { ChatCommandIo } from "./types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function capture() {
  const chunks: string[] = [];
  const stdout = { write(value: string) { chunks.push(value); return true; } };
  return { stdout, text: () => chunks.join("") };
}

function indicator(io: ChatCommandIo, width = 80) {
  return activity.createChatActivityIndicator({ io: { ...io, color: false }, enabled: true,
    label: "running tool", intervalMs: 120, maxWidth: width });
}

const sandbox = { root: "/fixture", readFile: async () => "before\n" } as unknown as LocalSandbox;

function request(name: string): ToolApprovalRequest {
  return asBuiltInCall({ id: "approval", callId: "call", toolName: name,
    arguments: { path: "note.txt", content: "after\n", oldString: "before", newString: "after" },
    reason: "test approval" });
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("approval paint ownership (UX-001)", () => {
  for (const width of [60, 80, 120]) {
    for (const kind of ["shell", "file_write", "edit_file", "file_delete"] as const) {
      it(`keeps the ${kind} answer prompt last while waiting at ${width} columns`, async () => {
        vi.useFakeTimers();
        const out = capture();
        const answer = deferred<string>();
        const reading = deferred<void>();
        const io: ChatCommandIo = { stdout: out.stdout, color: false, readControlLine: () => {
          out.stdout.write("▸ ");
          reading.resolve();
          return answer.promise;
        } };
        const spinner = indicator(io, width);
        spinner.start();
        const pending = kind === "shell"
          ? requestChatConfirmation({ ...io }, true, { command: "rm note.txt", risk: "high" })
          : makeChatApproveTool(io, true, sandbox, false, () => [])(request(kind));
        try {
          await reading.promise;
          const prompt = out.text();
          expect(prompt.endsWith("▸ ")).toBe(true);
          expect(prompt).toContain(kind === "file_write" ? "apply this edit?" : "Safety approval required");
          await vi.advanceTimersByTimeAsync(480);
          spinner.setLabel("updated while awaiting input");
          spinner.start();
          expect(out.text()).toBe(prompt);
          out.stdout.write("n\n");
          answer.resolve("n");
          const result = await pending;
          expect(typeof result === "boolean" ? result : result.approved).toBe(false);
          const settled = out.text();
          await vi.advanceTimersByTimeAsync(120);
          expect(out.text().slice(settled.length)).toContain("updated while awaiting input");
        } finally {
          answer.resolve("n");
          await pending;
          spinner.stop();
        }
      });
    }
  }

  // Line mode's own wiring: the turn's spinner writes through the receipt filter, approvals through the unfiltered io.
  it.each(["shell", "file_write", "edit_file", "file_delete"] as const)("stops a spinner that writes through the receipt filter while %s waits", async (kind) => {
    vi.useFakeTimers();
    const out = capture();
    const answer = deferred<string>();
    const reading = deferred<void>();
    const promptIo: ChatCommandIo = { stdout: out.stdout, color: false, readControlLine: () => {
      out.stdout.write("▸ ");
      reading.resolve();
      return answer.promise;
    } };
    const spinner = indicator(withDebugReceiptFilter(promptIo, () => false));
    spinner.start();
    const pending = kind === "shell"
      ? requestChatConfirmation(promptIo, true, { command: "rm note.txt", risk: "high" })
      : makeChatApproveTool(promptIo, true, sandbox, false, () => [])(request(kind));
    try {
      await reading.promise;
      const prompt = out.text();
      expect(prompt.endsWith("▸ ")).toBe(true);
      await vi.advanceTimersByTimeAsync(480);
      expect(out.text()).toBe(prompt);
    } finally {
      answer.resolve("n");
      await pending;
    }
    const settled = out.text();
    await vi.advanceTimersByTimeAsync(120);
    expect(out.text().slice(settled.length)).toContain("running tool");
    spinner.stop();
  });

  it.each(["shell", "file_write", "file_delete"])("pauses %s during injected confirmation and resumes after rejection", async (kind) => {
    vi.useFakeTimers();
    const out = capture();
    const answer = deferred<boolean>();
    const reading = deferred<void>();
    const io: ChatCommandIo = { stdout: out.stdout, color: false, confirm: async () => {
      out.stdout.write("injected approval > ");
      reading.resolve();
      return answer.promise;
    } };
    const spinner = indicator(io);
    spinner.start();
    const pending = kind === "shell"
      ? requestChatConfirmation(io, true, { command: "rm note.txt", risk: "high" })
      : makeChatApproveTool(io, true, sandbox, false, () => [])(request(kind));
    try {
      await reading.promise;
      const prompt = out.text();
      await vi.advanceTimersByTimeAsync(360);
      expect(out.text()).toBe(prompt);
      out.stdout.write("\n");
      answer.reject(new Error("input closed"));
      const result = await pending;
      expect(typeof result === "boolean" ? result : result.approved).toBe(false);
      const settled = out.text();
      await vi.advanceTimersByTimeAsync(120);
      expect(out.text().length).toBeGreaterThan(settled.length);
    } finally {
      answer.resolve(false);
      await pending;
      spinner.stop();
    }
  });

  it("releases a pause when the line source throws without swallowing its error", async () => {
    vi.useFakeTimers();
    const out = capture();
    const spinner = indicator({ stdout: out.stdout });
    spinner.start();
    await expect(requestChatConfirmation({ stdout: out.stdout, readControlLine: async () => {
      out.stdout.write("▸ \n");
      await vi.advanceTimersByTimeAsync(360);
      throw new Error("input closed");
    } }, true, { command: "rm note.txt", risk: "high" })).rejects.toThrow("input closed");
    const settled = out.text();
    await vi.advanceTimersByTimeAsync(120);
    expect(out.text().length).toBeGreaterThan(settled.length);
    spinner.stop();
  });

  it("scopes nested, idempotent pauses to the output, including starts and stops during input", async () => {
    vi.useFakeTimers();
    // This structural lookup lets the tests-only revision compile before the new API exists.
    const pause = (activity as unknown as { pauseChatActivity: (io: ChatCommandIo) => () => void }).pauseChatActivity;
    expect(pause).toBeTypeOf("function");
    const out = capture();
    const other = capture();
    const spinner = indicator({ stdout: out.stdout });
    const independent = indicator({ stdout: other.stdout });
    spinner.start();
    independent.start();
    const resume = pause({ stdout: out.stdout });
    out.stdout.write("▸ typed");
    const resumeNested = pause({ stdout: out.stdout, workspace: "/fixture" });
    const prompt = out.text();
    const otherBefore = other.text();
    spinner.stop(); // Must not erase the prompt on stop or restart.
    spinner.start();
    spinner.setLabel("latest tool");
    resume();
    resume();
    await vi.advanceTimersByTimeAsync(360);
    expect(out.text()).toBe(prompt);
    expect(other.text().length).toBeGreaterThan(otherBefore.length);
    out.stdout.write("\n");
    resumeNested();
    await vi.advanceTimersByTimeAsync(120);
    expect(out.text().slice(prompt.length)).toContain("latest tool");
    spinner.stop();
    independent.stop();
    const resumeStopped = pause({ stdout: out.stdout });
    const stopped = out.text();
    resumeStopped();
    await vi.advanceTimersByTimeAsync(360);
    expect(out.text()).toBe(stopped);
  });

  it.each(["file_read", "file_list", "file_search", "tool_search", "file_write", "file_delete", "edit_file", "shell", "terminal_exec", "delegate_to_society", "find_files", "grep", "custom_tool"])("terminates the durable %s header before activity restarts", (name) => {
    const out = capture();
    handleStreamRender({ kind: "model.stream.tool_call", toolCall: {
      id: "call", name, arguments: { path: "note.txt", query: "needle", command: "echo", args: ["ok"], task: "check note", pattern: "needle", name: "note.txt" }
    } }, { stdout: out.stdout }, () => undefined);
    expect(out.text().endsWith("\n")).toBe(true);
    const header = out.text();
    const spinner = indicator({ stdout: out.stdout });
    spinner.start();
    spinner.stop();
    expect(out.text().slice(0, header.length)).toBe(header);
    expect(out.text().slice(header.length)).toMatch(/^\r/);
  });
});
