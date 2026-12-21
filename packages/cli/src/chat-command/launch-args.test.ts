import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { chatPromptArgument, expandBackendModelArgument, loadChatPromptFileFlag, singleTurnInput } from "./launch-args.js";

describe("chatPromptArgument", () => {
  it("collects the positional tokens into one prompt and keeps the flags", () => {
    expect(chatPromptArgument(["--json", "hello"])).toEqual({ text: "hello", rest: ["--json"] });
    expect(chatPromptArgument(["--json", "summarise", "this", "repo"])).toEqual({ text: "summarise this repo", rest: ["--json"] });
  });

  it("never takes a value flag's value as the prompt", () => {
    expect(chatPromptArgument(["--model", "gpt-5", "--backend", "openai", "--json", "hi there"])).toEqual({
      text: "hi there",
      rest: ["--model", "gpt-5", "--backend", "openai", "--json"]
    });
    expect(chatPromptArgument(["--continue", "release notes"])).toBeUndefined();
    expect(chatPromptArgument(["--model=gpt-5", "hi"])).toEqual({ text: "hi", rest: ["--model=gpt-5"] });
  });

  it("returns undefined when there is no prompt", () => {
    expect(chatPromptArgument([])).toBeUndefined();
    expect(chatPromptArgument(["--json", "--backend", "echo"])).toBeUndefined();
    expect(chatPromptArgument(["--json", "  "])).toBeUndefined();
  });

  it("treats every token after -- as positional prompt text, even when starting with -", () => {
    expect(chatPromptArgument(["--json", "--events", "--", "- You are given a PyTorch state dictionary"])).toEqual({
      text: "- You are given a PyTorch state dictionary",
      rest: ["--json", "--events"]
    });
    expect(chatPromptArgument(["--json", "--", "--not-a-flag", "rest"])).toEqual({
      text: "--not-a-flag rest",
      rest: ["--json"]
    });
  });

  it("yields the prompt as the only line of input", async () => {
    const lines: string[] = [];
    for await (const line of singleTurnInput("hello")) {
      lines.push(line);
    }
    expect(lines).toEqual(["hello"]);
  });
});

describe("loadChatPromptFileFlag", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-prompt-file-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads UTF-8 prompt content from --prompt-file <path> and --prompt-file=<path>", () => {
    const filePath = path.join(dir, "task.txt");
    writeFileSync(filePath, "Line 1: run.sh\nLine 2: solve.py\n", "utf8");
    expect(loadChatPromptFileFlag(["--json", "--prompt-file", filePath, "--backend", "echo"])).toEqual({
      text: "Line 1: run.sh\nLine 2: solve.py\n",
      rest: ["--json", "--backend", "echo"]
    });
    expect(loadChatPromptFileFlag(["--json", `--prompt-file=${filePath}`])).toEqual({
      text: "Line 1: run.sh\nLine 2: solve.py\n",
      rest: ["--json"]
    });
  });

  it("errors cleanly on missing path, unreadable file, or empty file", () => {
    expect(loadChatPromptFileFlag(["--json", "--prompt-file"]).error).toContain("--prompt-file requires a file path");
    expect(loadChatPromptFileFlag(["--json", "--prompt-file="]).error).toContain("--prompt-file requires a file path");
    expect(loadChatPromptFileFlag(["--json", "--prompt-file", path.join(dir, "nope.txt")]).error).toContain("Failed to read --prompt-file");
    const emptyFile = path.join(dir, "empty.txt");
    writeFileSync(emptyFile, "   \n\t ", "utf8");
    expect(loadChatPromptFileFlag(["--json", "--prompt-file", emptyFile]).error).toContain("is empty");
  });

  it("passes through unchanged when --prompt-file is absent", () => {
    const args = ["--json", "hello"];
    expect(loadChatPromptFileFlag(args)).toEqual({ rest: args });
  });
});

describe("expandBackendModelArgument", () => {
  it("turns --model <backend>:<model> into --backend and --model", () => {
    expect(expandBackendModelArgument(["--json", "--model", "openai:gpt-4o-mini"])).toEqual([
      "--json",
      "--backend",
      "openai",
      "--model",
      "gpt-4o-mini"
    ]);
    expect(expandBackendModelArgument(["--model", "ollama:qwen2.5:3b"])).toEqual(["--backend", "ollama", "--model", "qwen2.5:3b"]);
  });

  it("leaves an explicit --backend, a bare id and an unknown prefix alone", () => {
    const withBackend = ["--backend", "ollama", "--model", "qwen2.5:3b"];
    expect(expandBackendModelArgument(withBackend)).toBe(withBackend);
    const bare = ["--model", "gpt-4o-mini"];
    expect(expandBackendModelArgument(bare)).toBe(bare);
    const unknown = ["--model", "qwen2.5:3b"];
    expect(expandBackendModelArgument(unknown)).toBe(unknown);
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "..", "dist", "index.js");

/** The built CLI with no credentials in reach: an empty HOME and only PATH inherited. */
describe.skipIf(!existsSync(bin))("omega chat --json from a script (built CLI, no credentials)", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-chat-json-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const run = (args: string[], extraEnv: Record<string, string> = {}, input = ""): { status: number | null; stdout: string; stderr: string; home: string } => {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const cwd = mkdtempSync(path.join(scratch, "cwd-"));
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd,
      encoding: "utf8",
      input,
      timeout: 120_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", ...extraEnv }
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, home };
  };
  const records = (stdout: string): Array<Record<string, unknown>> =>
    stdout
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("a positional prompt is answered: one JSON turn record, exit 0", () => {
    const result = run(["chat", "--json", "--backend", "echo", "hello"]);
    expect(result.status, result.stderr).toBe(0);
    const turns = records(result.stdout);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ turn: 1, input: "hello" });
    expect(String(turns[0]!.content)).toContain("Echo: hello");
    expect(String(turns[0]!.content)).not.toContain("/login");
  }, 150_000);

  it("--prompt-file runs the file contents as a single turn and rejects combining with positional prompt", () => {
    const promptPath = path.join(scratch, "prompt-file-test.txt");
    writeFileSync(promptPath, "hello from prompt file", "utf8");
    const ok = run(["chat", "--json", "--backend", "echo", "--prompt-file", promptPath]);
    expect(ok.status, ok.stderr).toBe(0);
    const turns = records(ok.stdout);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ turn: 1, input: "hello from prompt file" });
    expect(String(turns[0]!.content)).toContain("Echo: hello from prompt file");

    const conflict = run(["chat", "--json", "--backend", "echo", "--prompt-file", promptPath, "extra positional"]);
    expect(conflict.status).toBe(2);
    expect(conflict.stdout).toContain("Cannot pass both --prompt-file and a positional prompt argument.");
  }, 150_000);

  it("--json --model echo is an explicit quiet offline choice", () => {
    const result = run(["chat", "--json", "--model", "echo", "hello"]);
    expect(result.status, result.stderr).toBe(0);
    const turns = records(result.stdout);
    expect(turns).toHaveLength(1);
    expect(String(turns[0]!.content)).toBe("Echo: hello");
    expect(result.stdout).not.toContain("No model is connected");
    expect(result.stdout).not.toContain("/login to connect a model");
  }, 150_000);

  it("--model <vendor>:<model> with no key fails with JSON naming the key, exit 1, never echo", () => {
    const result = run(["chat", "--json", "--model", "openai:gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    const [record] = records(result.stdout);
    expect(JSON.stringify(record)).toContain("OPENAI_API_KEY");
    expect(result.stdout).not.toContain("Echo:");
    // The detail keeps the whole key-file path, however long the home directory (it was cut at 180 characters).
    const detail = String((record!.setupRequired as Record<string, unknown>).detail);
    expect(result.home.length).toBeGreaterThan(20);
    expect(detail.endsWith(`${result.home}/.omega/openai.key.`)).toBe(true);
    // The last record says the message was not sent and gives shell commands: there is no session for
    // setup mode's /retry-start or /exit.
    const last = records(result.stdout).at(-1)!;
    expect(last).toMatchObject({
      turn: 1,
      input: "hello",
      recovery: {
        protocol: "omega-chat-one-shot-startup-failure/v0",
        status: "not-sent",
        fix: "run `omega setup` (or set OPENAI_API_KEY), then run this command again.",
        next: ["omega login openai --api-key", "omega setup"]
      }
    });
    expect(result.stdout).not.toContain("startupRemediationBlock");
    expect(JSON.stringify(last)).not.toMatch(/\/retry-start|\/exit/u);
  }, 150_000);

  it("--json with no key: neither record names a slash command (the first one was setup mode's 28 KB receipt with /retry)", () => {
    for (const model of ["openai/gpt-4o-mini", "anthropic/claude-sonnet-4-5", "gemini/gemini-2.5-flash", "openai:gpt-4o-mini"]) {
      const result = run(["chat", "--json", "--model", model, "hello"]);
      expect(result.status, result.stdout).toBe(1);
      const all = records(result.stdout);
      expect(all, result.stdout).toHaveLength(2);
      expect(all[0]!.setupRequired).toMatchObject({
        protocol: "omega-chat-one-shot-setup-required/v0",
        status: "setup-required",
        cause: "startup-auth-failure"
      });
      expect(Object.keys(all[0]!)).toEqual(["setupRequired"]);
      // Paths are not commands: the scratch directory (and its realpath) is taken out before looking for `/word`.
      const text = [scratch, realpathSync(scratch)].reduce((out, dir) => out.split(dir).join("<scratch>"), result.stdout);
      expect(text, model).not.toMatch(/(^|[\s"'`(|[])\/[a-z][a-z-]*/mu);
      expect(result.stdout.length, model).toBeLessThan(2_000);
    }
  }, 300_000);

  it("--model <vendor>/<model> with no key names that vendor, never echo, and a command that stores its key", () => {
    const json = run(["chat", "--json", "--model", "openai/gpt-4o-mini", "hello"]);
    expect(json.status).toBe(1);
    const setup = records(json.stdout)[0]!.setupRequired as Record<string, unknown>;
    expect(setup).toMatchObject({ backend: "openai", model: "openai/gpt-4o-mini" });
    expect(String(setup.detail)).toContain("Store one with `omega login openai --api-key`, or set OPENAI_API_KEY.");
    expect(json.stdout).not.toContain("providers add");
    expect(records(json.stdout).at(-1)).toMatchObject({ recovery: { next: ["omega login openai --api-key", "omega setup"] } });
    const human = run(["chat", "--model", "openai/gpt-4o-mini", "hello"]);
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("⚠ Omega can't chat yet: openai could not start — No openai credential is configured here.");
    expect(human.stdout).toContain("Fix: run `omega setup` (or set OPENAI_API_KEY), then run this command again.");
    expect(`${human.stdout}${json.stdout}`).not.toMatch(/echo could not start|"backend":"echo"/u);
    // The resolver's code stays in the JSON detail for scripts; the human line starts at the words.
    expect(human.stdout).not.toContain("no_credential");
  }, 150_000);

  it("--backend gateway with no OMEGA_MODEL_BASE_URL and the prompt piped in names the endpoint as the fix", () => {
    // The piped start opens the startup shell, which said "run `omega setup` in another terminal, then type
    // /retry-start here". Neither sets the endpoint, and a variable set in another terminal does not reach this chat.
    const piped = run(["chat", "--backend", "gateway"], {}, "what is in notes.txt?\n");
    expect(piped.stdout).toContain("Omega can't chat yet: gateway could not start — The gateway backend needs an OpenAI-compatible endpoint");
    expect(piped.stdout).toContain("Fix: /exit, then set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key) and start omega chat again.");
    expect(piped.stdout).not.toContain("omega setup` in another terminal");
  }, 150_000);

  it("OMEGA_CHAT_LIVE with no OMEGA_MODEL_BASE_URL names the gateway it selected, never echo", () => {
    // chat --help: "then OMEGA_CHAT_LIVE selects the gateway, which needs OMEGA_MODEL_BASE_URL". The start failed
    // naming "echo could not start", and --json recorded "backend":"echo".
    const human = run(["chat", "hello"], { OMEGA_CHAT_LIVE: "1" });
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("Omega can't chat yet: gateway could not start — The gateway backend needs an OpenAI-compatible endpoint");
    const json = run(["chat", "--json", "hello"], { OMEGA_CHAT_LIVE: "1" });
    expect(json.status).toBe(1);
    expect(records(json.stdout)[0]!.setupRequired).toMatchObject({ backend: "gateway" });
    expect(`${human.stdout}${json.stdout}`).not.toMatch(/echo could not start|"backend":"echo"/u);
    // The fix is the endpoint: `omega setup` and OMEGA_MODEL_API_KEY alone do not start the gateway.
    expect(human.stdout).toContain("Fix: set OMEGA_MODEL_BASE_URL to an OpenAI-compatible endpoint (and OMEGA_MODEL_API_KEY when it needs a key)");
    expect(human.stdout).not.toContain("omega setup");
    expect(records(json.stdout).at(-1)).toMatchObject({ recovery: { next: [], fix: expect.stringContaining("OMEGA_MODEL_BASE_URL") } });
  }, 150_000);

  it("--model with no backend fails with JSON, exit 1, never echo", () => {
    const result = run(["chat", "--json", "--model", "gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    const [record] = records(result.stdout);
    expect(JSON.stringify(record)).toContain("names no backend");
    // The hint is the <vendor>:<model> form this launch takes, not a registry route that goes elsewhere.
    expect(JSON.stringify(record)).toContain("--model <vendor>:gpt-4o-mini");
    expect(JSON.stringify(record)).not.toContain("<vendor>/<model>");
    expect(result.stdout).not.toContain("Echo:");
  }, 150_000);

  // Without --json the prompt argument is still one turn with no session after it, so the screen never
  // offers setup mode's /retry-start, /now or /exit: it names the fix and exits 1.
  it("a human launch with no key says to run this command again after setup, once, exit 1", () => {
    const result = run(["chat", "--model", "openai:gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("⚠ Omega can't chat yet: openai could not start — No openai credential found.");
    expect(result.stdout).toContain("Fix: run `omega setup` (or set OPENAI_API_KEY), then run this command again.");
    expect(result.stdout).toContain("The message was not sent.");
    expect(result.stdout.split("Omega can't chat yet").length).toBe(2);
    expect(result.stdout).not.toMatch(/\/retry-start|\/exit|\/now|Echo:/u);
  }, 150_000);

  it("a human launch with a model and no backend names the missing backend, not echo", () => {
    const result = run(["chat", "--model", "gpt-4o-mini", "hello"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("⚠ Omega can't chat yet: --model gpt-4o-mini names no backend, and none is configured");
    expect(result.stdout).toContain("start again with --model <vendor>:gpt-4o-mini");
    expect(result.stdout).not.toMatch(/echo could not start|<vendor>\/<model>|\/retry-start|Echo:/u);
  }, 150_000);
});
