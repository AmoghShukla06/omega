import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resolveChatBackend } from "./backend-resolution.js";
import { augmentArgsWithConfig } from "./config.js";
import { CHAT_MODEL_CHOICE_HELP, chatHelpText } from "./help-text.js";

/**
 * `omega chat --help` said "A real model is wired only when OMEGA_CHAT_LIVE is set; otherwise an in-process echo provider
 * backs the loop", while `--backend ollama` answered with a real model and the variable unset. The help now states the
 * order `resolveChatBackend` applies; each test below runs one rule of that sentence against the resolver.
 */
const home = mkdtempSync(path.join(tmpdir(), "omega-chat-model-choice-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
// Vertex prints a one-line notice on stderr when it is chosen without a --backend.
afterEach(() => vi.restoreAllMocks());

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, HOME: home, ...extra }) as NodeJS.ProcessEnv;
const resolve = (args: readonly string[], extra?: Record<string, string>) => resolveChatBackend({ env: env(extra) }, args);
const text = CHAT_MODEL_CHOICE_HELP.join(" ");

describe("chat --help says how the model is chosen, in the resolver's order", () => {
  it("the help names the rules in order, and no line ties a real model to OMEGA_CHAT_LIVE", () => {
    const order = ["--backend <b>", "chat.config.json", "--model <vendor>/<model>", "Vertex AI", "OMEGA_CHAT_LIVE", "whose key you saved", "echo model"];
    const at = order.map((phrase) => text.indexOf(phrase));
    expect(at.every((index) => index >= 0), JSON.stringify(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const help = chatHelpText();
    for (const line of CHAT_MODEL_CHOICE_HELP) expect(help).toContain(line);
    expect(help).not.toMatch(/only when OMEGA_CHAT_LIVE|in-process echo provider backs/u);
  });

  it("--backend picks the backend: ollama is a real model with OMEGA_CHAT_LIVE unset, and needs no key", async () => {
    const resolved = await resolve(["--backend", "ollama"]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.keylessFallback).toBeUndefined();
    expect(resolved.provider.id).not.toMatch(/echo/u);
  });

  it("the saved backend applies only when no --backend is given", () => {
    expect(augmentArgsWithConfig([], { backend: "ollama" })).toEqual(["--backend", "ollama"]);
    expect(augmentArgsWithConfig(["--backend", "echo"], { backend: "ollama" })).toEqual(["--backend", "echo"]);
  });

  it("a --model <vendor>/<model> names its own vendor; a --backend that names another one wins", async () => {
    for (const model of ["openai/gpt-4o-mini", "openai:gpt-4o-mini"]) {
      const named = await resolve(["--model", model]);
      expect(named.ok, model).toBe(false);
      if (named.ok) throw new Error("unreachable");
      expect(named.message.toLowerCase(), model).toContain("openai");
    }
    const echo = await resolve(["--backend", "echo", "--model", "openai/gpt-4o-mini"]);
    expect(echo.ok).toBe(true);
    if (!echo.ok) throw new Error(echo.message);
    expect(echo.provider.id).toMatch(/echo/u);
  });

  it("with neither: a readable Vertex key selects vertex, before OMEGA_CHAT_LIVE", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const key = path.join(home, "sa.json");
    writeFileSync(key, JSON.stringify({
      client_email: "omega-vertex@my-gcp-project.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
      project_id: "my-gcp-project"
    }));
    const resolved = await resolve([], { OMEGA_VERTEX_CREDS: key, OMEGA_CHAT_LIVE: "1" });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.provider.id).toMatch(/^vertex:/u);
  });

  it("then OMEGA_CHAT_LIVE selects the gateway, which needs OMEGA_MODEL_BASE_URL; a --backend overrides it", async () => {
    const missing = await resolve([], { OMEGA_CHAT_LIVE: "1" });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error("unreachable");
    expect(missing.message).toContain("OMEGA_MODEL_BASE_URL");
    const gateway = await resolve([], { OMEGA_CHAT_LIVE: "1", OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
    expect(gateway.ok).toBe(true);
    if (!gateway.ok) throw new Error(gateway.message);
    expect(gateway.keylessFallback).toBeUndefined();
    expect(gateway.provider.id).not.toMatch(/echo/u);
    const explicit = await resolve(["--backend", "echo"], { OMEGA_CHAT_LIVE: "1" });
    expect(explicit.ok && explicit.provider.id).toMatch(/echo/u);
  });

  it("otherwise the offline echo model answers, saying so; an API key alone picks nothing", async () => {
    for (const extra of [{}, { OPENAI_API_KEY: "sk-test-not-used" }]) {
      const resolved = await resolve([], extra);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.keylessFallback).toBe(true);
    }
  });
});
