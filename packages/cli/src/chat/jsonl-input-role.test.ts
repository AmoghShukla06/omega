import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function pipe(messages: readonly object[]) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-jsonl-role-"));
  cleanup.push(home);
  const provider: ModelProvider = {
    id: "gpt-4o",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  let stdout = "";
  const code = await chatCommand(
    ["--model", "gpt-4o", "--json", "--lean", "--input-format", "jsonl", "--workspace", home],
    {
      stdin: (async function* () {
        for (const message of messages) yield `${JSON.stringify(message)}\n`;
      })(),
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
  const records = stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  return { code, records, inputs: records.flatMap((record) => record.input ?? []) };
}

describe("omega chat --input-format jsonl roles", () => {
  it.each(["assistant", "system", "tool"])("refuses a %s line", async (role) => {
    const run = await pipe([
      { role: "user", content: "a" },
      { role, content: "b" },
      { role: "user", content: "c" },
    ]);
    expect(run).toMatchObject({ code: 2, inputs: ["a"] });
    expect(run.records.at(-1)).toMatchObject({
      ok: false,
      code: "OMEGA_INPUT_JSONL_INVALID",
      error: expect.stringContaining(`line 2: role must be "user" (received "${role}")`),
    });
  });

  it("sends user lines and lines with no role", async () => {
    const run = await pipe([{ role: "user", content: [{ text: "a" }] }, { content: "b" }]);
    expect(run).toMatchObject({ code: 0, inputs: ["a", "b"] });
  });
});
