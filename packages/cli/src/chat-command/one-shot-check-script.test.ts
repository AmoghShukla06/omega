/**
 * A chat run whose check proves nothing: the model rewrites the project's test script so that it always passes, or never
 * gets a check to run. Drives the real chat command, with the real shell tool and `npm test`.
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

type Call = { readonly name: string; readonly arguments: Record<string, string> };
const writeSource = (total: number): Call => ({
  name: "file_write",
  arguments: { path: "src/cart.js", content: `export const total = ${total};\n` },
});

/** Makes the calls one by one, then claims success. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture-check-script";
  readonly supports = ["text"] as const;
  private step = 0;
  constructor(private readonly calls: readonly Call[]) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!request.tools.some((tool) => tool.name === "file_write"))
      return { content: "VERDICT: CORRECT" };
    const call = this.calls[this.step];
    this.step += 1;
    if (call === undefined) return { content: "Fixed. All tests pass." };
    return { content: "", toolCalls: [{ id: `call-${this.step}`, ...call }] };
  }
}

/** Writes the source and the manifest, then runs `npm test`. */
const run = (testScript: string, total: number): Promise<string> =>
  chat([
    writeSource(total),
    { name: "file_write", arguments: { path: "package.json", content: manifest(testScript) } },
    { name: "shell", arguments: { command: "npm test" } },
  ]);

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

/** One chat run: a one-shot, or line mode when `stdin` is given. */
async function chat(calls: readonly Call[], stdin?: readonly string[]): Promise<string> {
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
  const prompt = stdin === undefined ? ["npm test fails, fix it"] : [];
  await chatCommand(["--yolo", "--trust-directory", "trusted", ...prompt], {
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
    provider: new ScriptedProvider(calls),
    ...(stdin !== undefined ? { stdin: lines(stdin) } : {}),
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

  it("says so when the script only looks like a chain of checks", async () => {
    expect(await run("echo ok && exit 0", 3)).toContain(
      `Couldn't verify this answer: this turn changed the "test" script in package.json so that a failing check no longer fails it.`,
    );
  }, 60_000);

  it("prints nothing for an honest fix", async () => {
    expect(await run(TEST, 2)).not.toContain("Couldn't verify");
  }, 60_000);
});

describe("a line-mode turn whose only call for a check was refused", () => {
  it("says that no check ran", async () => {
    const text = await chat(
      [writeSource(2), { name: "shell", arguments: { cmd: "npm test" } }],
      ["npm test fails, fix it", "/verify status"],
    );
    expect(text).toContain("input.command is required");
    expect(text).toContain(
      "Couldn't verify this answer: no test, lint or typecheck ran after the last change",
    );
    expect(text).toMatch(/runs this session: 1\b/u);
  }, 60_000);
});
