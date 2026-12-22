// `omega chat --flag=value` means `--flag value`. The launch check accepted both forms while most readers knew only the
// second, so a turn cap or a separate store given with `=` was dropped without a word. Through the real chat command.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { splitChatFlagValues } from "./launch-args.js";

describe("splitChatFlagValues", () => {
  it("makes two arguments of a value flag given with =, and keeps any = in the value", () => {
    expect(
      splitChatFlagValues([
        "--json",
        "--max-turns=2",
        "--memory-store=m.json",
        "--title=a=b",
        "hi",
      ]),
    ).toEqual(["--json", "--max-turns", "2", "--memory-store", "m.json", "--title", "a=b", "hi"]);
  });

  it("leaves everything else as typed", () => {
    // A switch, an unknown flag, --continue (whose word is optional), a value that would read as a flag, and prompt text.
    const args = [
      "--json=true",
      "--nope=1",
      "--continue=parser fix",
      "--title=--x",
      "say",
      "a=b",
      "--",
      "--max-turns=2",
    ];
    expect(splitChatFlagValues(args)).toEqual(args);
  });
});

describe("omega chat launch flags given as --flag=value", () => {
  let workspace: string, stdout: string, stderr: string, rounds: number;
  beforeAll(() => {
    installNetworkGuard();
  });
  beforeEach(() => {
    stdout = "";
    stderr = "";
    rounds = 0;
    workspace = mkdtempSync(path.join(tmpdir(), "omega-flag-equals-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  /** A model that lists files forever, each time another folder, until round 12. */
  const looping: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate() {
      return { content: "" };
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      rounds += 1;
      if (rounds > 12) {
        yield { kind: "model.stream.completed", response: { content: "done" } };
        return;
      }
      const call = {
        id: `call-${rounds}`,
        name: "file_list",
        arguments: { path: ".", limit: rounds },
      };
      yield { kind: "model.stream.tool_call", toolCall: call };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [call] } };
    },
  };
  const chat = (flags: readonly string[]) =>
    chatCommand(["--json", "--model", "fixture", "--no-learning", ...flags, "look around"], {
      workspace,
      isTty: false,
      provider: looping,
      memory: new InMemoryMemoryStore(),
      stdout: {
        write(value) {
          stdout += value;
          return true;
        },
      },
    });

  it("caps the rounds with --max-turns=2 as with --max-turns 2", async () => {
    await chat(["--max-turns", "2"]);
    const spaced = rounds;
    rounds = 0;
    await chat(["--max-turns=2"]);
    expect(spaced).toBeGreaterThan(0);
    expect(spaced).toBeLessThan(12);
    expect(rounds).toBe(spaced);
  });

  it.each([["--max-turns=abc"], ["--max-turns=0"], ["--max-turns=-1"]])(
    "refuses %s instead of running without a cap",
    async (flag) => {
      const outcome = await chat([flag]).catch((error: unknown) => String(error));
      expect(outcome).not.toBe(0);
      expect(rounds).toBe(0);
      expect(`${stdout}${stderr}${outcome}`).toContain(
        "--max-turns needs a whole number of rounds >= 1",
      );
    },
  );

  it.each([["--max-turns="], ["--session-store="], ["--session-store=--x"]])(
    "refuses %s, which gives no value",
    async (flag) => {
      expect(await chat([flag])).not.toBe(0);
      expect(rounds).toBe(0);
      expect(stdout).toContain("missing-arguments");
    },
  );

  it("keeps the session in the store named with =, not in the project's shared one", async () => {
    await chat([
      `--session-store=${path.join(workspace, "own", "sessions.json")}`,
      "--max-turns=2",
    ]);
    // The store writes a directory beside the path it is given, named after it.
    const under = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
    expect(
      under(path.join(workspace, "own")).filter((name) => name.startsWith("sessions")),
    ).not.toEqual([]);
    expect(
      under(path.join(workspace, ".omega")).filter((name) => name.startsWith("chat-sessions")),
    ).toEqual([]);
  });
});
