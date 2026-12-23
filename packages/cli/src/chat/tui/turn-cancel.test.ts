/**
 * TURN CANCEL regression suite — "cancel means cancel", "the affordance does not lie", and "a
 * message is never silently lost".
 *
 * Every test here was written against a REPRODUCED defect and proven to FAIL on the pre-fix code.
 *
 *   T5  Esc must abort a running `!` shell command. The HUD claims "working… Esc or Ctrl-C to
 *       interrupt" for a quick shell, but `interrupt()` returned immediately unless a MODEL turn was
 *       in flight, so Esc was a hard no-op: no kill, no salvage line, no status change. Measured
 *       live with `!sleep 60` and Esc at t≈26 s — the `sleep` was still alive 27 s later and the
 *       turn only ended when the 30 s tool timeout fired.
 *
 *   T6  The busy footer promised "⏎ queue next turn" while Enter actually STEERED, and on a
 *       text-only turn (most chat) a steer has no tool boundary to land at: it waited out the whole
 *       turn and was only reconciled at settle. The footer now names steering; the receipt now
 *       reports, at Enter-time, whether this turn can still reach a boundary.
 *
 *   T8  A submit that lands before startup finishes was ECHOED into the transcript by App and then
 *       DISCARDED by the controller — the user saw their own message sitting in the conversation
 *       having never run, and it was gone from the composer too.
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent, type ToolCall } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { listGovernedShellChildren } from "../kill-tree.js";
import { tuiSteerOf } from "../steer-delivery.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** A provider whose turn stays in flight until the test releases it (no network, no timers). */
class HeldProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private release: () => void = () => {};
  private readonly held: Promise<void> = new Promise<void>((resolve) => { this.release = resolve; });
  finish(): void { this.release(); }
  async generate(): Promise<{ content: string }> {
    await this.held;
    return { content: "done" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "thinking" };
    await this.held;
    yield { kind: "model.stream.completed", response: { content: "done" } };
  }
}

/** A provider that streams one fixed reply, so a turn completes without a network call. */
class FixtureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly reply: string) {}
  async generate(): Promise<{ content: string }> {
    return { content: this.reply };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: this.reply };
    yield { kind: "model.stream.completed", response: { content: this.reply } };
  }
}

/** Runs one `shell` command as its turn; the answer after it is never reached when the turn is interrupted. */
class ShellCommandProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly command: string) {}
  private answer(request: unknown): { content: string; toolCalls?: ToolCall[] } {
    return JSON.stringify(request).includes("esc-shell-1")
      ? { content: "done" }
      : { content: "", toolCalls: [{ id: "esc-shell-1", name: "shell" as ToolCall["name"], arguments: { command: this.command } }] };
  }
  async generate(request: unknown): Promise<{ content: string; toolCalls?: ToolCall[] }> {
    return this.answer(request);
  }
  async *stream(request: unknown): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): {
  readonly handlers: TuiEventHandlers;
  readonly messages: TuiMessage[];
  readonly status: Partial<TuiStatus>[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => { messages.push(m); },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => { status.push(s); },
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages, status };
}

const exists = async (p: string): Promise<boolean> => {
  try { await access(p); return true; } catch { return false; }
};

describe.skipIf(process.platform === "win32")("Esc ends everything the turn's shell command started", () => {
  it("also a child that left the command's process group, and counts it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cancel-detached-"));
    const c = collector();
    const script = path.join(dir, "parent.cjs");
    const pidFile = path.join(dir, "child.pid");
    await writeFile(
      script,
      [
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { detached: true, stdio: "ignore" });',
        'require("node:fs").writeFileSync(process.argv[2], String(child.pid));',
        'setInterval(() => {}, 60_000);'
      ].join("\n"),
      "utf8"
    );
    const controller = createLiveTuiController({
      io: { provider: new ShellCommandProvider(`${process.execPath} ${script} ${pidFile}`), memory: new InMemoryMemoryStore(), workspace: dir },
      args: ["--model", "fixture", "--dangerously-allow-all-tools"],
      workspaceRoot: dir
    });
    c.handlers.onApproval = (request) => { controller.resolveApproval(request.id, "once"); };
    let child = 0;
    try {
      await controller.start(c.handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("run the command");
      await vi.waitFor(async () => {
        child = Number(await readFile(pidFile, "utf8"));
        expect(child).toBeGreaterThan(0);
      }, { timeout: 30000 });

      controller.interrupt();

      await vi.waitFor(() => {
        expect(() => process.kill(child, 0), "the child outlived the turn").toThrow();
      }, { timeout: 5000 });
      await vi.waitFor(() => {
        expect(c.messages.map((m) => m.text).join("\n")).toMatch(/⊘ interrupted — killed [23] processes/u);
      }, { timeout: 5000 });
    } finally {
      if (child > 0) {
        try { process.kill(child, "SIGKILL"); } catch { /* already ended */ }
      }
      await controller.shutdown?.();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 70000);
});

describe("T5 — Esc cancels a running `!` shell command", () => {
  it("kills the spawned process, says so, and returns the HUD to ready", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cancel-"));
    const c = collector();
    try {
      // A child that writes a marker only if it is allowed to keep running. If the cancel is real
      // the marker never appears; if Esc is a no-op (the defect) the marker lands.
      const marker = path.join(dir, "late-marker.txt");
      const script = path.join(dir, "slow-child.cjs");
      await writeFile(
        script,
        `setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "LATE"); }, 5000);`,
        "utf8"
      );

      const controller = createLiveTuiController({
        io: { provider: new FixtureProvider("x"), memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir
      });
      await controller.start(c.handlers);
      expect(controller.runShell).toBeDefined();

      // NOTE: no shell quoting — the kill-tree matches a child by its literal command line, which is
      // exactly what a real `!sleep 60` produces. (tmpdir paths contain no spaces on this platform.)
      controller.runShell!(`${process.execPath} ${script}`);
      // Wait until the quick shell has actually claimed the HUD …
      await vi.waitFor(() => {
        expect(c.status.some((s) => s.busy === true)).toBe(true);
      }, { timeout: 8000 });
      // … AND until the governed child really exists. This is the realistic shape of the defect the
      // owner hit (Esc seconds into a long command); the spawn-race variant is covered below.
      // Generous window: this is the test's PRECONDITION, not its claim — sandbox admission does real
      // work (canonical-path + anti-leak checks) before the fork, and on a loaded box that fork has
      // been observed to take >8 s. A short window here fails the run for the wrong reason.
      await vi.waitFor(() => {
        expect(listGovernedShellChildren({ rootPid: process.pid }).length).toBeGreaterThan(0);
      }, { timeout: 30000 });

      const statusCountBeforeEsc = c.status.length;
      controller.interrupt();

      // 1. The user gets an ACKNOWLEDGEMENT. Silence was the original defect.
      await vi.waitFor(() => {
        const note = c.messages.find((m) => m.role === "system" && /⊘ interrupted/.test(m.text));
        expect(note, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      }, { timeout: 8000 });

      // 2. The HUD leaves "working" — a cancelled turn is not still running.
      await vi.waitFor(() => {
        const after = c.status.slice(statusCountBeforeEsc);
        expect(after.some((s) => s.busy === false)).toBe(true);
      }, { timeout: 8000 });

      // 3. The PROCESS is actually dead — the whole point. Wait past the child's own deadline.
      await new Promise((resolve) => setTimeout(resolve, 7000));
      expect(await exists(marker), "the cancelled child kept running and wrote its marker").toBe(false);

      controller.stop?.();
    } finally {
      // Never let cleanup mask a real assertion failure.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 70000);

  it("kills a child that had not forked yet when Esc landed (the spawn race)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cancel-race-"));
    const c = collector();
    try {
      const marker = path.join(dir, "race-marker.txt");
      const script = path.join(dir, "race-child.cjs");
      await writeFile(
        script,
        `setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(marker)}, "LATE"); }, 5000);`,
        "utf8"
      );
      const controller = createLiveTuiController({
        io: { provider: new FixtureProvider("x"), memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir
      });
      await controller.start(c.handlers);

      // Esc IMMEDIATELY — before the OS has forked the governed child. A kill sweep aimed at the
      // process table finds nothing at this instant, so the cancel has to travel with the command
      // itself (the abort signal the sandbox honours) or the command outlives its own cancellation.
      controller.runShell!(`${process.execPath} ${script}`);
      controller.interrupt();

      // The cancel must have found a LIVE lane to cancel — without this the marker assertion below
      // would also pass if the command had simply never been started.
      await vi.waitFor(() => {
        const note = c.messages.find((m) => m.role === "system" && /⊘ interrupted/.test(m.text));
        expect(note, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      }, { timeout: 8000 });

      await new Promise((resolve) => setTimeout(resolve, 7000));
      expect(await exists(marker), "a child that spawned just after Esc survived the cancel").toBe(false);
      controller.stop?.();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45000);

  it("Esc while idle stays a no-op — no phantom interrupt line", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-cancel-idle-"));
    const c = collector();
    try {
      const controller = createLiveTuiController({
        io: { provider: new FixtureProvider("x"), memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir
      });
      await controller.start(c.handlers);
      const before = c.messages.length;
      controller.interrupt();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(c.messages.slice(before).filter((m) => /⊘ interrupted/.test(m.text))).toEqual([]);
      controller.stop?.();
    } finally {
      // Never let cleanup mask a real assertion failure.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30000);
});

describe("T8 — a message submitted before the session is ready is held, never discarded", () => {
  it("runs the held message once startup completes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-prready-"));
    const c = collector();
    try {
      const controller = createLiveTuiController({
        io: { provider: new FixtureProvider("held-turn-ran"), memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir
      });

      // Submit BEFORE start() resolves — the pre-ready window the owner hit.
      const started = controller.start(c.handlers);
      controller.submit("PRE-READY-MESSAGE");
      await started;

      // The user is told it is held, not dropped …
      await vi.waitFor(() => {
        const held = c.messages.find((m) => m.role === "system" && /holding your message/.test(m.text));
        expect(held, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      }, { timeout: 8000 });

      // … and it actually RUNS: the discard used to leave the echoed bubble with no turn behind it.
      await vi.waitFor(() => {
        expect(c.status.some((s) => s.busy === true)).toBe(true);
      }, { timeout: 10000 });

      controller.stop?.();
    } finally {
      // Never let cleanup mask a real assertion failure.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45000);
});

describe("T6 — Enter-while-busy says AT ONCE when a steer cannot land in this turn", () => {
  it("a turn that has reached no tool boundary reports the follow-up outcome at registration, not at settle", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-steer-"));
    const c = collector();
    const provider = new HeldProvider();
    try {
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace: dir },
        args: ["--model", "fixture"],
        workspaceRoot: dir
      });
      await controller.start(c.handlers);
      const steer = tuiSteerOf(controller);
      expect(steer, "the live controller must expose steering").toBeDefined();

      controller.submit("write me a haiku");
      await vi.waitFor(() => {
        expect(c.status.some((s) => s.busy === true)).toBe(true);
      }, { timeout: 10000 });

      // Enter-while-busy, on the ordinary text-only turn the owner actually has.
      const ack = steer!.steer("actually, make it about the sea");

      // It IS registered (steering is the behaviour the footer now advertises) …
      expect(ack.registered).toBe(true);
      // … and the receipt tells the truth about this turn RIGHT NOW: pre-fix it promised the tool
      // boundary flatly ("lands at the next tool boundary"), and the user only discovered at settle
      // that no boundary ever came.
      expect(ack.receipt).toContain("has not reached a tool boundary yet");
      expect(ack.receipt).toContain("runs as the next turn instead");
      expect(ack.receipt).toContain("Esc stops the turn and hands your text back");

      // The prediction must match the outcome: let the turn finish and confirm the steer really did
      // fall through to the follow-up queue (the settle-time reconciliation the receipt warned of).
      provider.finish();
      await vi.waitFor(() => {
        const deferred = c.messages.find((m) => /queued for a follow-up turn/.test(m.text));
        expect(deferred, c.messages.map((m) => m.text.slice(0, 60)).join(" | ")).toBeDefined();
      }, { timeout: 15000 });

      controller.stop?.();
    } finally {
      provider.finish();
      // Never let cleanup mask a real assertion failure.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45000);
});
