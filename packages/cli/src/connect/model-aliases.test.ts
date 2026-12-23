import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RuntimeContextManager, modelContextWindow, type ContextReviewInput } from "@omega/core";
import { CONNECT_VENDORS, DEFAULT_MODELS, resolveConnectBackend } from "./backend.js";
import { canonicalizeModelAlias, modelAliasNames } from "./model-aliases.js";
import { OmegaConnectStore, type ConnectVendor } from "./store.js";

/** The harness profiles' monitor thresholds (agent-harness profiles.ts): compaction at 70% of the window. */
const THRESHOLDS = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 } as const;

function review(estTokens: number): ContextReviewInput {
  return {
    turn: 1,
    anchor: { systemPrompt: "You are a helpful assistant.", goal: "Answer.", constraints: [] },
    messages: [{ role: "user", content: "hello" }],
    estTokens,
    recallCoverage: 0,
    rotSignals: [],
    repeatCount: 0,
    turnsSinceCoreProgress: 0,
    sandboxId: "sbx-1"
  };
}

describe("canonicalizeModelAlias (M7 model-name shorthand)", () => {
  it("maps anthropic shorthands to canonical ids", () => {
    expect(canonicalizeModelAlias("anthropic", "opus")).toBe("claude-opus-5-5");
    expect(canonicalizeModelAlias("anthropic", "sonnet")).toBe("claude-sonnet-5-5");
    expect(canonicalizeModelAlias("anthropic", "haiku")).toBe("claude-haiku-5-5");
    expect(canonicalizeModelAlias("anthropic", "fable")).toBe("claude-fable-5-1");
  });

  it("resolves `fable` to the newest Claude Fable, claude-fable-5-1, and a route to it sizes the context window to its cited 1,000,000", async () => {
    // Lead ruling 223: `fable` names Claude Fable 5.1, whose window Anthropic's pages give as "Context window 1M tokens"
    // (MODEL_FAMILY_WINDOWS in @omega/core). At e0177305a it named Claude Fable 5, which then took the 180,000 default.
    expect.soft(canonicalizeModelAlias("anthropic", " FABLE ")).toBe("claude-fable-5-1");
    expect.soft(modelContextWindow(`anthropic:${canonicalizeModelAlias("anthropic", "fable")}`)).toEqual({
      tokens: 1_000_000,
      source: "family",
      model: "anthropic:claude-fable-5-1"
    });
    // The route `/model fable` builds on the anthropic backend: Connect canonicalizes the shorthand, and a context
    // manager sized from that provider takes Fable 5.1's window and asks for compaction at 70% of it, not before.
    const home = mkdtempSync(path.join(tmpdir(), "omega-fable-alias-"));
    const fixtureCredential = ["fixture", "anthropic", "credential"].join("-");
    try {
      const env = { HOME: home, OMEGA_HOME: home, ANTHROPIC_API_KEY: fixtureCredential } as NodeJS.ProcessEnv;
      const resolved = await resolveConnectBackend({ vendor: "anthropic", model: "fable", store: new OmegaConnectStore({ dir: home, env }), env });
      if (!resolved.ok) {
        expect(resolved.reason).not.toContain(fixtureCredential);
        throw new Error(resolved.reason);
      }
      expect.soft(resolved.model).toBe("claude-fable-5-1");
      const manager = new RuntimeContextManager({ thresholds: THRESHOLDS, model: resolved.provider });
      expect.soft(manager.window).toEqual({ tokens: 1_000_000, source: "family", model: "claude-fable-5-1" });
      expect(JSON.stringify(manager.window)).not.toContain(fixtureCredential);
      expect.soft((await manager.reviewTurn(review(699_999))).decision.action, "at 699,999").toBe("continue");
      expect.soft((await manager.reviewTurn(review(700_000))).decision.action, "at 700,000").toBe("compact");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("matches the setup page's table of shorthands: each row's shorthands give its model, and every shorthand has a row", () => {
    const page = readFileSync(new URL("../../../../docs/public-docs/chat/setup-and-login.md", import.meta.url), "utf8");
    const section = page.slice(page.indexOf("### Model shorthands"));
    const rows = section.slice(0, section.indexOf("\n\n", section.indexOf("| Backend |"))).split("\n").filter((line) => /^\| `/.test(line));
    const listed = new Map<string, Set<string>>();
    for (const row of rows) {
      const [backend = "", shorthands = "", model = ""] = row.split("|").slice(1).map((cell) => cell.trim());
      const vendor = /`([^`]+)`/.exec(backend)![1]! as ConnectVendor;
      const target = /`([^`]+)`/.exec(model)![1]!;
      for (const [, name] of shorthands.matchAll(/`([^`]+)`/g)) {
        expect.soft(canonicalizeModelAlias(vendor, name!), row).toBe(target);
        listed.set(vendor, (listed.get(vendor) ?? new Set()).add(name!));
      }
    }
    for (const vendor of CONNECT_VENDORS) {
      expect.soft([...(listed.get(vendor) ?? [])].sort(), vendor).toEqual([...modelAliasNames(vendor)].sort());
    }
    // The `fable` row says it is the newest Claude Fable.
    expect(rows.find((row) => row.includes("`fable`"))).toMatch(/`claude-fable-5-1`.*newest/);
  });

  it("is case-insensitive and trims", () => {
    expect(canonicalizeModelAlias("anthropic", "  OPUS ")).toBe("claude-opus-5-5");
    expect(canonicalizeModelAlias("openai", "GPT")).toBe("gpt-5.5");
  });

  it("passes canonical ids through unchanged", () => {
    expect(canonicalizeModelAlias("anthropic", "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(canonicalizeModelAlias("google", "gemini-2.5-pro")).toBe("gemini-2.5-pro");
  });

  it("keeps the Google default and the gemini shorthands off gemini-2.5-flash, which Google refuses to new users", () => {
    // The Gemini API answers 404 "no longer available to new users" for gemini-2.5-flash and names
    // gemini-3.5-flash-lite as the replacement, so a default or shorthand on the old id fails every turn.
    expect(DEFAULT_MODELS.google).toBe("gemini-3.5-flash-lite");
    expect(canonicalizeModelAlias("google", "gemini")).toBe(DEFAULT_MODELS.google);
    expect(canonicalizeModelAlias("google", "gemini-flash")).toBe(DEFAULT_MODELS.google);
    // An explicit id is still the caller's choice and passes through.
    expect(canonicalizeModelAlias("google", "gemini-2.5-flash")).toBe("gemini-2.5-flash");
  });

  it("names no shorthand after a model its vendor has ended", () => {
    // Moonshot ended the K2 models and Perplexity sonar-reasoning; both name these replacements.
    expect(canonicalizeModelAlias("moonshot", "kimi")).toBe(DEFAULT_MODELS.moonshot);
    expect(canonicalizeModelAlias("moonshot", "kimi-k2")).toBe("kimi-k3.1-pro");
    expect(canonicalizeModelAlias("perplexity", "sonar-reasoning")).toBe("sonar-reasoning-pro");
    // Alibaba ended qwen-turbo in two of its regions only: no shorthand offers it, and the id still passes through.
    expect(modelAliasNames("qwen")).not.toContain("qwen-turbo");
    expect(canonicalizeModelAlias("qwen", "qwen-turbo")).toBe("qwen-turbo");
  });

  it("passes unknown ids through unchanged (never guesses)", () => {
    expect(canonicalizeModelAlias("anthropic", "claude-9-ultra")).toBe("claude-9-ultra");
    expect(canonicalizeModelAlias("google", "google/gemini-3.5-flash")).toBe("google/gemini-3.5-flash");
  });

  it("has no shorthands for fast-moving catalog vendors (pass-through)", () => {
    expect(canonicalizeModelAlias("groq", "opus")).toBe("opus");
    expect(modelAliasNames("groq")).toEqual([]);
  });

  it("exposes shorthand names for discovery", () => {
    expect(modelAliasNames("anthropic")).toEqual(expect.arrayContaining(["opus", "sonnet", "haiku", "fable"]));
  });
});
