import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatLaunchError, maybeRunChatTui } from "../chat-command/tui-routing.js";
import { MEMORY_CHAT_USER_ID_CONFLICT, MEMORY_CHAT_USER_ID_INVALID, type ChatRefusal } from "./chat-user-id.js";
import type { ChatCommandIo } from "./types.js";

// each `--user` launch refusal carries the envelope (code, cause, next, kind) and exits 2 (usage). Kind "input" (refusal spec r3).

const words = (text: string): number => text.trim().split(/\s+/u).length;

function expectEnvelope(refusal: ChatRefusal | undefined, code: string): void {
  expect(refusal).toBeDefined();
  expect(Object.keys(refusal!).sort()).toEqual(["cause", "code", "docs", "kind", "next", "retryable"]);
  expect(refusal!.code).toBe(code);
  expect(refusal!.code).toMatch(/^MEMORY_[A-Z0-9_]+$/u);
  expect(refusal!.kind).toBe("input");
  expect(refusal!.docs).toBe("https://docs.futureagi.com/docs/omega/chat");
  expect(refusal!.retryable).toBe(false);
  for (const field of [refusal!.cause, refusal!.next]) {
    expect(field.length).toBeGreaterThan(0);
    expect(words(field)).toBeLessThanOrEqual(40);
    expect(field).not.toContain("\n");
  }
}

const INVALID_PATHS: readonly (readonly string[])[] = [
  ["--user"],
  ["--user", ""],
  ["--user", "   "],
  ["--user", "a b"],
  ["--user="],
  ["--user-id"],
  ["--user-id="],
  ["--user", "--no-tui"],
  ["--user", "x".repeat(129)],
];

describe("chat --user launch refusal envelope (chatLaunchError)", () => {
  it.each(INVALID_PATHS.map((args) => [JSON.stringify(args), args] as const))("refuses %s: exit 2, invalid code", (_label, args) => {
    const error = chatLaunchError(args, {});
    expect(error?.exitCode).toBe(2);
    expectEnvelope(error?.refusal, MEMORY_CHAT_USER_ID_INVALID);
    expect(error?.stdout).toBeUndefined();
    // Human form: two lines, the cause then `Next: <next>`.
    expect(error!.message).toBe(`${error!.refusal!.cause}\nNext: ${error!.refusal!.next}\n`);
  });

  it("refuses two different ids across --user and --user-id with the conflict code", () => {
    const error = chatLaunchError(["--user", "a", "--user-id", "b"], {});
    expect(error?.exitCode).toBe(2);
    expectEnvelope(error?.refusal, MEMORY_CHAT_USER_ID_CONFLICT);
  });

  it("with --json prints the envelope as one JSON line for stdout", () => {
    for (const [args, code] of [
      [["--json", "--user"], MEMORY_CHAT_USER_ID_INVALID],
      [["--json", "--user", "a b"], MEMORY_CHAT_USER_ID_INVALID],
      [["--json", "--user=a", "--user-id=b"], MEMORY_CHAT_USER_ID_CONFLICT],
    ] as const) {
      const error = chatLaunchError(args, {});
      expect(error?.exitCode, JSON.stringify(args)).toBe(2);
      expect(error?.stdout).toBe(true);
      expect(error!.message.endsWith("\n")).toBe(true);
      expect(error!.message.trimEnd().split("\n")).toHaveLength(1);
      const parsed = JSON.parse(error!.message) as { refusal: ChatRefusal };
      expect(Object.keys(parsed)).toEqual(["refusal"]);
      expectEnvelope(parsed.refusal, code);
      expect(parsed.refusal).toEqual(error!.refusal);
    }
  });

  it("admits a valid id, a trimmed id and the same id twice", () => {
    expect(chatLaunchError(["--user", "dana"], {})).toBeUndefined();
    expect(chatLaunchError(["--user-id=lee@example.test"], {})).toBeUndefined();
    expect(chatLaunchError(["--user", " dana "], {})).toBeUndefined();
    expect(chatLaunchError(["--user", "dana", "--user-id", "dana"], {})).toBeUndefined();
  });

  it("leaves the launch refusals of other flags as they are at base", () => {
    expect(chatLaunchError(["--session"], {})?.exitCode).toBe(1);
    expect(chatLaunchError(["--session"], {})?.refusal).toBeUndefined();
    expect(chatLaunchError(["--events"], {})).toEqual({ message: "omega chat did not start: --events requires --json.\n", exitCode: 2 });
  });
});

describe("chat --user refusal through the launch surfaces (in process)", () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function capture(): { io: ChatCommandIo; text: () => string } {
    const root = mkdtempSync(path.join(tmpdir(), "omega-chat-user-refusal-"));
    roots.push(root);
    const chunks: string[] = [];
    const io: ChatCommandIo = {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: false,
      color: false,
      env: { HOME: root, OMEGA_HOME: path.join(root, ".omega-home") },
      workspace: root,
    };
    return { io, text: () => chunks.join("") };
  }

  function captureStderr(): () => string {
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((value: string | Uint8Array) => {
      chunks.push(String(value));
      return true;
    }) as typeof process.stderr.write);
    return () => chunks.join("");
  }

  // The first import of chat-command.js loads the whole chat graph.
  it("chatCommand: --user \"\" exits 2 with the two-line refusal on stderr and nothing on stdout", async () => {
    const { chatCommand } = await import("../chat-command.js");
    const out = capture();
    const stderr = captureStderr();
    await expect(chatCommand(["--no-tui", "--user", ""], out.io)).resolves.toBe(2);
    expect(out.text()).toBe("");
    const lines = stderr().trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]!.startsWith("Next: ")).toBe(true);
  }, 180_000);

  it("chatCommand: --json --user \"a b\" exits 2 with the JSON envelope on stdout", async () => {
    const { chatCommand } = await import("../chat-command.js");
    const out = capture();
    const stderr = captureStderr();
    await expect(chatCommand(["--json", "--user", "a b"], out.io)).resolves.toBe(2);
    expect(stderr()).toBe("");
    const parsed = JSON.parse(out.text()) as { refusal: ChatRefusal };
    expectEnvelope(parsed.refusal, MEMORY_CHAT_USER_ID_INVALID);
  }, 180_000);

  it("counting: a refused launch is not a failed run; it writes no session record and no memory record", async () => {
    const { InMemoryMemoryStore, InMemoryDurableRunStore } = await import("@omega/core");
    const { chatCommand } = await import("../chat-command.js");
    const out = capture();
    captureStderr();
    const memory = new InMemoryMemoryStore();
    const sessionStore = new InMemoryDurableRunStore();
    await expect(chatCommand(["--no-tui", "--user", "a b"], { ...out.io, memory, sessionStore })).resolves.toBe(2);
    expect(await sessionStore.list()).toEqual([]);
    expect(await memory.list()).toEqual([]);
    expect(out.text()).not.toMatch(/failed|error/iu);
  }, 180_000);

  it("chatCommand: conflicting --user and --user-id exit 2 with the conflict code", async () => {
    const { chatCommand } = await import("../chat-command.js");
    const out = capture();
    captureStderr();
    await expect(chatCommand(["--json", "--user", "a", "--user-id", "b"], out.io)).resolves.toBe(2);
    expectEnvelope((JSON.parse(out.text()) as { refusal: ChatRefusal }).refusal, MEMORY_CHAT_USER_ID_CONFLICT);
  }, 180_000);

  it("maybeRunChatTui refuses a bare --user before mounting, exit 2", async () => {
    const out = capture();
    const stderr = captureStderr();
    await expect(maybeRunChatTui(["--tui", "--user"], out.io)).resolves.toBe(2);
    expect(out.text()).toBe("");
    expect(stderr().trimEnd().split("\n")).toHaveLength(2);
    const json = capture();
    await expect(maybeRunChatTui(["--tui", "--json", "--user="], json.io)).resolves.toBe(2);
    expectEnvelope((JSON.parse(json.text()) as { refusal: ChatRefusal }).refusal, MEMORY_CHAT_USER_ID_INVALID);
  });
});
