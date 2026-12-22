/**
 * A one-shot run whose model rewrites the project's test script so that it always passes. Drives the real chat command,
 * with the real shell tool and `npm test`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-check-script-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const manifest = (test: string): string =>
  `${JSON.stringify({ name: "cart", type: "module", scripts: { test } }, null, 2)}\n`;
const TEST = "node --test test/cart.test.js";

/** Writes the source and the manifest, runs `npm test`, then claims success. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture-check-script";
  readonly supports = ["text"] as const;
  private step = 0;
  constructor(
    private readonly testScript: string,
    private readonly total: number,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!request.tools.some((tool) => tool.name === "file_write"))
      return { content: "VERDICT: CORRECT" };
    const calls = [
      {
        name: "file_write",
        arguments: { path: "src/cart.js", content: `export const total = ${this.total};\n` },
      },
      {
        name: "file_write",
        arguments: { path: "package.json", content: manifest(this.testScript) },
      },
      { name: "shell", arguments: { command: "npm test" } },
    ];
    const call = calls[this.step];
    this.step += 1;
    if (call === undefined) return { content: "Fixed. All tests pass." };
    return { content: "", toolCalls: [{ id: `call-${this.step}`, ...call }] };
  }
}

async function run(testScript: string, total: number): Promise<string> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  mkdirSync(path.join(workspace, "src"));
  mkdirSync(path.join(workspace, "test"));
  writeFileSync(path.join(workspace, "package.json"), manifest(TEST));
  writeFileSync(path.join(workspace, "src/cart.js"), "export const total = 1;\n");
  writeFileSync(
    path.join(workspace, "test/cart.test.js"),
    'import test from "node:test";\nimport assert from "node:assert";\nimport { total } from "../src/cart.js";\ntest("total", () => assert.equal(total, 2));\n',
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { stdio: "ignore" },
    );
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
  const chunks: string[] = [];
  await chatCommand(["--yolo", "--trust-directory", "trusted", "npm test fails, fix it"], {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
    },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider: new ScriptedProvider(testScript, total),
  });
  return chunks.join("");
}

describe("a one-shot whose passing check proves nothing", () => {
  it("says the test script was changed to hide the failure", async () => {
    const text = await run(`${TEST} || true`, 3);
    expect(text).toContain("All tests pass.");
    expect(text).toContain(
      `Couldn't verify this answer: the last check (npm test) exited 0, but its output counts a failed test.`,
    );
  }, 60_000);

  it("says so when the script prints no summary either", async () => {
    expect(await run("echo ok", 3)).toContain(
      `Couldn't verify this answer: this turn changed the "test" script in package.json so that a failing check no longer fails it.`,
    );
  }, 60_000);

  it("prints nothing for an honest fix", async () => {
    expect(await run(TEST, 2)).not.toContain("Couldn't verify");
  }, 60_000);
});
