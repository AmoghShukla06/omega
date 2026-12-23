import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import type { ChatToolResultRecord } from "./types.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function shellTurn(command: string): Promise<readonly ChatToolResultRecord[]> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-shell-exit-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-shell-exit-ws-"));
  cleanup.push(home, workspace);
  let calls = 0;
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    async generate() {
      calls += 1;
      return calls === 1
        ? {
            content: "",
            toolCalls: [{ id: "call-1", name: "shell", arguments: { command } }],
          }
        : { content: "done" };
    },
  };
  let stdout = "";
  const code = await chatCommand(
    [
      ...["--model", "gpt-4o", "--json", "--workspace", workspace],
      ...["--trust-directory", "trusted", "--dangerously-allow-all-tools", "--verify-gate", "off"],
      "run it",
    ],
    {
      stdout: {
        isTTY: false,
        write: (chunk: string) => {
          stdout += chunk;
          return true;
        },
      },
      provider,
      env: { ...process.env, OMEGA_HOME: home, HOME: home },
    },
  );
  expect(code, stdout).toBe(0);
  const turn = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as { readonly toolResults?: readonly ChatToolResultRecord[] })
    .find((record) => record.toolResults !== undefined);
  return turn?.toolResults ?? [];
}

describe("a shell command in the omega chat --json turn record", () => {
  it("carries the exit code of a command that failed", async () => {
    expect(await shellTurn("exit 3")).toEqual([
      { id: "call-1", name: "shell", ok: true, summary: "exit 3", exitCode: 3 },
    ]);
  });

  it("carries exit code 0 of a command that passed", async () => {
    expect(await shellTurn("true")).toEqual([
      { id: "call-1", name: "shell", ok: true, summary: "exit 0", exitCode: 0 },
    ]);
  });
});
