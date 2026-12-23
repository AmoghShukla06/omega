import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTuiSlash } from "./slash.js";
import {
  createModelRegistrySlash,
  runModelRegistryArgv,
  wizardFor,
} from "./model-registry-slash.js";
import { resetModelRegistryCache } from "../../connect/model-registry-overlay.js";

describe("routing: /model add, /models import, /provider …", () => {
  it("sends registry verbs to the model registry and keeps /model <query> on the picker", () => {
    expect(resolveTuiSlash("/model add")).toEqual({
      kind: "modelRegistry",
      argv: ["models", "add"],
    });
    expect(resolveTuiSlash("/model edit claude-opus-4-8 --context 1000000")).toEqual({
      kind: "modelRegistry",
      argv: ["models", "edit", "claude-opus-4-8", "--context", "1000000"],
    });
    expect(resolveTuiSlash("/models import https://openrouter.ai/api/v1/models")).toEqual({
      kind: "modelRegistry",
      argv: ["models", "import", "https://openrouter.ai/api/v1/models"],
    });
    expect(resolveTuiSlash("/model gpt-4o")).toEqual({ kind: "modelPicker", query: "gpt-4o" });
    expect(resolveTuiSlash("/model")).toEqual({ kind: "modelPicker" });
    expect(resolveTuiSlash("/provider")).toEqual({
      kind: "modelRegistry",
      argv: ["providers", "list"],
    });
    expect(resolveTuiSlash("/provider add")).toEqual({
      kind: "modelRegistry",
      argv: ["providers", "add"],
    });
    expect(resolveTuiSlash("/providers discover my-vllm")).toEqual({
      kind: "modelRegistry",
      argv: ["providers", "discover", "my-vllm"],
    });
    expect(resolveTuiSlash("/provider frobnicate")).toMatchObject({
      kind: "usage",
      command: "/provider",
    });
  });
});

function harness() {
  const lines: string[] = [];
  const runs: (readonly string[])[] = [];
  const secretPrompts: string[] = [];
  const privateInputs: (string | undefined)[] = [];
  const slash = createModelRegistrySlash(() => ({
    echo: (text) => {
      lines.push(`> ${text}`);
    },
    say: (text) => {
      lines.push(text);
    },
    requestSecret: (prompt) => {
      secretPrompts.push(prompt);
    },
    run: async (argv, stdin) => {
      runs.push(stdin === undefined ? argv : [...argv, `<stdin:${stdin}>`]);
      privateInputs.push(stdin);
      return "receipt";
    },
  }));
  return { slash, lines, runs, secretPrompts, privateInputs };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("inline prompts", () => {
  it("/model add asks for the id, provider, context and price, then runs omega models add", async () => {
    const { slash, lines, runs } = harness();
    slash.start(["models", "add"], "/model add");
    expect(slash.pending()).toBe(true);
    expect(lines.at(-1)).toContain("Model id?");
    expect(slash.answer("gpt-9")).toBe(true);
    expect(lines.at(-1)).toContain("Provider?");
    slash.answer("OpenAI");
    slash.answer("1m");
    slash.answer("2 8");
    await flush();
    expect(slash.pending()).toBe(false);
    expect(runs).toEqual([
      [
        "models",
        "add",
        "gpt-9",
        "--provider",
        "openai",
        "--context",
        "1m",
        "--input-price",
        "2",
        "--output-price",
        "8",
      ],
    ]);
    expect(lines.at(-1)).toBe("receipt");
  });

  it.each([
    ["a backslash", "https://llm.example.net\\v1"],
    ["a space", "https://llm.example.net/v1 beta"],
    ["an invisible character", "https://llm\u200b.example.net/v1"],
  ])("/provider add asks for the base URL again when it has %s", (_what, baseUrl) => {
    const { slash, lines, runs } = harness();
    slash.start(["providers", "add"], "/provider add");
    expect(lines.at(-1)).toContain("Base URL?");
    slash.answer(baseUrl);
    expect(lines.join("\n")).toContain("must not contain spaces, invisible characters or a backslash");
    expect(lines.at(-1)).toContain("Base URL?");
    slash.answer("https://llm.example.net/v1");
    expect(lines.at(-1)).toContain("Provider id?");
    expect(runs).toEqual([]);
  });

  it("re-asks on a bad answer and treats Enter as the default for optional questions", async () => {
    const { slash, lines, runs } = harness();
    slash.start(["models", "add", "my-model"]);
    slash.answer("openai");
    slash.answer("lots");
    expect(lines.at(-2)).toContain("Type a token count");
    slash.answer("");
    slash.answer("");
    await flush();
    expect(runs).toEqual([["models", "add", "my-model", "--provider", "openai"]]);
  });

  it("/provider add offers a masked key for a custom provider and never echoes it", async () => {
    const { slash, lines, runs, secretPrompts } = harness();
    slash.start(["providers", "add"], "/provider add");
    slash.answer("https://vllm.example.com/v1");
    slash.answer("");
    expect(lines.at(-1)).toContain("Credential?");
    slash.answer("key");
    expect(secretPrompts).toEqual([expect.stringContaining("API key")]);
    const key = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnop0123456789";
    expect(lines.join("\n")).not.toContain(key);
    slash.submitSecret(key);
    slash.answer("y");
    await flush();
    expect(runs).toEqual([
      [
        "providers",
        "add",
        "--openai-compatible",
        "https://vllm.example.com/v1",
        "--id",
        "vllm-example",
        "--key-stdin",
        "--discover",
        `<stdin:${key}>`,
      ],
    ]);
  });

  it("/provider add opens a masked key entry for built-in providers", async () => {
    const { slash, runs, secretPrompts } = harness();
    slash.start(["providers", "add", "anthropic"], "/provider add anthropic");
    expect(secretPrompts).toEqual([expect.stringContaining("anthropic")]);
    slash.submitSecret("sk-ant-test");
    await flush();
    expect(runs).toEqual([["providers", "add", "anthropic", "--key-stdin", "<stdin:sk-ant-test>"]]);
  });

  it("a keyless local server with no discovery", async () => {
    const { slash, runs } = harness();
    slash.start(["providers", "add"]);
    slash.answer("http://localhost:11434/v1");
    slash.answer("ollama-box");
    slash.answer("");
    slash.answer("n");
    await flush();
    expect(runs).toEqual([
      [
        "providers",
        "add",
        "--openai-compatible",
        "http://localhost:11434/v1",
        "--id",
        "ollama-box",
        "--keyless",
      ],
    ]);
  });

  it("/models import asks for the source; a typed slash command cancels and runs as usual", async () => {
    const { slash, lines, runs } = harness();
    slash.start(["models", "import"]);
    expect(lines.at(-1)).toContain("Import from?");
    expect(slash.answer("/help")).toBe(false);
    expect(slash.pending()).toBe(false);
    expect(lines.at(-1)).toBe("(prompt cancelled)");
    slash.start(["models", "import"]);
    slash.answer("https://openrouter.ai/api/v1/models");
    slash.answer("");
    slash.answer("");
    await flush();
    expect(runs).toEqual([["models", "import", "https://openrouter.ai/api/v1/models"]]);
    slash.start(["models", "import"]);
    expect(slash.answer("cancel")).toBe(true);
    expect(lines.at(-1)).toBe("Cancelled — nothing was changed.");
  });

  it("rotates an account through the masked overlay, never the composer, and private stdin", async () => {
    const { slash, lines, runs, secretPrompts, privateInputs } = harness();
    slash.start(["providers", "rotate", "acct_openai_demo"]);
    expect(secretPrompts).toHaveLength(1);
    expect(secretPrompts[0]).toContain("New API key");
    // While the overlay holds the key, a composer line is not taken as the answer.
    expect(slash.answer("typed-in-composer")).toBe(true);
    expect(slash.submitSecret("new-secret-key")).toBe(true);
    await flush();
    expect(slash.pending()).toBe(false);
    expect(runs).toEqual([["providers", "rotate", "acct_openai_demo", "--key-stdin", "<stdin:new-secret-key>"]]);
    expect(privateInputs).toEqual(["new-secret-key"]);
    expect(lines.join("\n")).not.toContain("new-secret-key");
  });

  it("asks for the account first, then opens the masked overlay for its new key", async () => {
    const { slash, runs, secretPrompts } = harness();
    slash.start(["providers", "rotate"]);
    expect(secretPrompts).toHaveLength(0);
    slash.answer("acct_openai_demo");
    expect(secretPrompts).toHaveLength(1);
    slash.submitSecret("next-secret-key");
    await flush();
    expect(runs).toEqual([["providers", "rotate", "acct_openai_demo", "--key-stdin", "<stdin:next-secret-key>"]]);
  });

  it("runs complete forms at once", () => {
    expect(wizardFor(["models", "edit", "gpt-4o", "--context", "1m"])).toBeUndefined();
    expect(wizardFor(["models", "add", "x", "--provider", "openai"])).toBeUndefined();
    expect(
      wizardFor([
        "providers",
        "add",
        "--openai-compatible",
        "https://x.example.com/v1",
        "--keyless",
      ]),
    ).toBeUndefined();
    expect(wizardFor(["providers", "list"])).toBeUndefined();
    expect(wizardFor(["models", "remove"])?.questions.map((q) => q.key)).toEqual(["id"]);
  });
});

describe("the TUI runs the same command", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-registry-slash-"));
    mkdirSync(path.join(root, "home"), { recursive: true });
    resetModelRegistryCache();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    resetModelRegistryCache();
  });

  it("writes models.json and returns the receipt text", async () => {
    const env = { OMEGA_HOME: path.join(root, "home") };
    const text = await runModelRegistryArgv(
      ["models", "edit", "claude-opus-4-8", "--provider", "anthropic", "--context", "1000000"],
      { env, cwd: root },
    );
    expect(text).toContain("Saved an override for anthropic/claude-opus-4-8");
    expect(text).toContain("1M ctx");
    expect(
      JSON.parse(readFileSync(path.join(root, "home", "models.json"), "utf8")).models[0]
        .contextWindow,
    ).toBe(1_000_000);
    const list = await runModelRegistryArgv(["providers", "list"], { env, cwd: root });
    expect(list).toContain("No provider accounts configured");
  });

  it("answers --key-stdin at once instead of reading the terminal the TUI owns", async () => {
    const env = { OMEGA_HOME: path.join(root, "home") };
    const text = await runModelRegistryArgv(
      [
        "providers",
        "add",
        "--openai-compatible",
        "https://llm.example.com/v1",
        "--id",
        "piped",
        "--key-stdin",
      ],
      { env, cwd: root },
    );
    expect(text).toContain("No key on stdin");
    expect(existsSync(path.join(root, "home", "models.json"))).toBe(false);
  });
});
