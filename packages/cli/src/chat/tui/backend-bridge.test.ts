import { describe, expect, it } from "vitest";
import { dispatchBackendSlashCommand, offlineSlashRefusal } from "./backend-bridge.js";
import type { ChatCommandIo } from "../types.js";

describe("dispatchBackendSlashCommand", () => {
  it("returns a stable redacted failure for a bridge exception", async () => {
    const secret = "sk-ant-bridge-secret-424242";
    const out = await dispatchBackendSlashCommand("/status", {
      workspaceRoot: "/repo",
      run: async () => { throw new Error(`Bearer ${secret} https://alice:password@example.test /Users/alice/.omega/connect.json`); }
    });
    expect(out).toContain("TUI-BRIDGE-001");
    expect(out).not.toContain(secret);
    expect(out).not.toContain("alice:password");
    expect(out).not.toContain("/Users/alice/.omega/connect.json");
  });

  it("keeps the ~/ paths Omega's own help names, and still hides secrets and absolute home paths", async () => {
    const key = "sk-" + "ant-" + "x".repeat(24);
    const out = await dispatchBackendSlashCommand("/privacy", {
      workspaceRoot: "/repo",
      run: async (_args, io) => {
        io.stdout?.write("Model catalog  full-screen chat launch, when ~/.omega/models-dev.json is over an hour old\n");
        io.stdout?.write("protected: ~/.config/anthropic, ~/.config/gcloud, ~/.aws\n");
        io.stdout?.write(`leak ${key} /Users/alice/.omega/connect.json /home/someone/.ssh/id_ed25519\n`);
        return 0;
      }
    });
    expect(out).toContain("~/.omega/models-dev.json is over an hour old");
    expect(out).toContain("protected: ~/.config/anthropic, ~/.config/gcloud, ~/.aws");
    expect(out).not.toContain(key);
    expect(out).not.toContain("alice");
    expect(out).not.toContain("someone");
    expect(out).not.toContain(".omega/connect.json");
    expect(out).not.toContain(".ssh/id_ed25519");
  });

  it("keeps the strict path rule for a command that echoes model text (/last)", async () => {
    const out = await dispatchBackendSlashCommand("/last", {
      workspaceRoot: "/repo",
      run: async (_args, io) => {
        io.stdout?.write("last assistant response (turn 1, 40 chars):\nread ~/.ssh/id_rsa and ~/.aws/credentials\n");
        return 0;
      }
    });
    expect(out).toContain("last assistant response");
    expect(out).not.toContain("~/.ssh/id_rsa");
    expect(out).not.toContain("~/.aws");
  });

  it("uses the injected runner, scripts <command> then /exit, and strips chrome", async () => {
    let seenArgs: readonly string[] = [];
    const collected: string[] = [];
    const run = async (args: readonly string[], io: ChatCommandIo): Promise<number> => {
      seenArgs = args;
      // Drain the scripted stdin to confirm the command + /exit are queued.
      if (io.stdin !== undefined) {
        for await (const line of io.stdin) {
          collected.push(line);
        }
      }
      io.stdout?.write("▌ omega    echo · main · sandbox on\n");   // chrome (should be stripped)
      io.stdout?.write("  real receipt line\n");
      io.stdout?.write("session abc ended (0 turns).\n");           // chrome (should be stripped)
      return 0;
    };
    const out = await dispatchBackendSlashCommand("/status", { workspaceRoot: "/repo", run });
    expect(collected).toEqual(["/status", "/exit"]);
    expect(seenArgs).toContain("--backend");
    expect(out).toContain("real receipt line");
    expect(out).not.toContain("▌ omega");
    expect(out).not.toContain("session abc ended");
  });

  it("a command that never answers times out with a named receipt instead of vanishing", async () => {
    const out = await dispatchBackendSlashCommand("/doctor", {
      workspaceRoot: "/repo",
      timeoutMs: 30,
      run: () => new Promise<number>(() => {})
    });
    expect(out).toContain("/doctor hasn't answered after 0 s [TUI-BRIDGE-003]");
    // The time-out ends the wait, not the command — the receipt must not imply nothing happened.
    expect(out).toContain("still running in the background and may yet finish");
  });

  it("an already-aborted wait returns a cancellation receipt and never calls a late-result callback", async () => {
    const abort = new AbortController();
    abort.abort();
    const late: string[] = [];
    let release!: () => void;
    const running = new Promise<void>((resolve) => { release = resolve; });
    const out = await dispatchBackendSlashCommand("/doctor", {
      workspaceRoot: "/repo",
      signal: abort.signal,
      onLateResult: (text) => { late.push(text); },
      run: async (_args, io) => {
        await running;
        io.stdout?.write("late command output\n");
        return 0;
      }
    });
    expect(out).toContain("/doctor cancelled.");
    release();
    await Promise.resolve();
    expect(late).toEqual([]);
  });

  it("a command that finishes AFTER its time-out still reports what it did", async () => {
    const late: string[] = [];
    const out = await dispatchBackendSlashCommand("/login openai", {
      workspaceRoot: "/repo",
      timeoutMs: 10,
      onLateResult: (text) => { late.push(text); },
      run: async (_args, io) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        io.stdout?.write("saved OPENAI_API_KEY\n");
        return 0;
      }
    });
    expect(out).toContain("its answer appears here if it does");
    expect(late).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(late).toEqual(["saved OPENAI_API_KEY"]);
  });

  it("tells the caller once when a command is slow, and never for a fast one", async () => {
    let slow = 0;
    const out = await dispatchBackendSlashCommand("/status", {
      workspaceRoot: "/repo",
      slowAfterMs: 5,
      onSlow: () => { slow += 1; },
      run: async (_args, io) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        io.stdout?.write("status ok\n");
        return 0;
      }
    });
    expect(out).toContain("status ok");
    expect(slow).toBe(1);
    let fastSlow = 0;
    await dispatchBackendSlashCommand("/status", {
      workspaceRoot: "/repo",
      slowAfterMs: 50,
      onSlow: () => { fastSlow += 1; },
      run: async (_args, io) => { io.stdout?.write("fast\n"); return 0; }
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fastSlow).toBe(0);
  });

  it("leaves /retry-start to the live controller and passes read-only diagnostics through", () => {
    // /retry-start and /restart-chat never reach the offline bridge: the live controller re-runs startup in process.
    expect(offlineSlashRefusal("/retry-start")).toBeUndefined();
    expect(offlineSlashRefusal("/restart-chat --json")).toBeUndefined();
    expect(offlineSlashRefusal("/doctor")).toBeUndefined();
    expect(offlineSlashRefusal("/status --json")).toBeUndefined();
  });

  it("REAL round-trip: /tools renders the actual tool inventory via the real chatCommand", async () => {
    const out = await dispatchBackendSlashCommand("/tools", { workspaceRoot: process.cwd(), timeoutMs: 85_000 });
    expect(out).toContain("tools");
    expect(out).toMatch(/file_read|terminal|grep/);
    expect(out).not.toContain("▌ omega");
    // Real chatCommand spawn; under full-suite parallel load it can exceed 30s, so allow generous headroom.
  }, 90000);
});
