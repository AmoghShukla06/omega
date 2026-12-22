import { describe, expect, it } from "vitest";
import type { ConnectCredential } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  API_KEY_VENDOR_CHOICES,
  API_KEY_VENDORS,
  importedProviderKeysNote,
  modelPickNeedsApiKey,
  reuseExistingLogin,
  storeProviderApiKey
} from "./auth-actions.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/backend.js";

function fakeStore(held: Partial<Record<string, ConnectCredential>> = {}) {
  const saved: ConnectCredential[] = [];
  return {
    saved,
    setCredential: async (c: ConnectCredential) => { saved.push(c); return c; },
    storedCredential: async (vendor: string) => held[vendor]
  };
}

describe("auth-actions (Phase AUTH — real in-TUI auth)", () => {
  it("reuse: persists an existing Codex login + reports the vendor", async () => {
    const store = fakeStore();
    const codexCred: ConnectCredential = { vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("k", "openai-apiKey"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: true, credential: codexCred })
    });
    expect(out).toEqual({ ok: true, vendor: "openai" });
    expect(store.saved[0]!.vendor).toBe("openai");
  });

  it("reuse: imports Claude Code after Codex misses", async () => {
    const store = fakeStore();
    const claudeCred: ConnectCredential = { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("claude-token", "anthropic-oauth"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readClaudeCode: async () => ({ ok: true, credential: claudeCred })
    });
    expect(out).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]!.vendor).toBe("anthropic");
  });

  it("reuse: imports a GitHub Copilot editor login when Codex is absent", async () => {
    const store = fakeStore();
    const copilotCred: ConnectCredential = { vendor: "github-copilot", authMode: "oauth", secret: new RedactedSecret("gho-editor", "github-copilot-oauth"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readCopilot: async () => ({ ok: true, credential: copilotCred })
    }, ["codex", "github-copilot"]);
    expect(out).toEqual({ ok: true, vendor: "github-copilot" });
    expect(store.saved[0]!.vendor).toBe("github-copilot");
  });

  it("reuse: reports a clean reason when nothing is reusable (never throws)", async () => {
    const store = fakeStore();
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readClaudeCode: async () => ({ ok: false, reason: "no claude" }),
      readCopilot: async () => ({ ok: false, reason: "no copilot" })
    });
    expect(out.ok).toBe(false);
    expect(out.reason).toMatch(/no codex/);
    expect(out.reason).toMatch(/no claude/);
    expect(store.saved).toHaveLength(0);
  });

  it("api key: persists a pasted key as an apiKey credential", async () => {
    const store = fakeStore();
    const out = await storeProviderApiKey(store, "anthropic", "  sk-ant-xyz  ");
    expect(out).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]!.authMode).toBe("apiKey");
    expect(store.saved[0]!.source).toBe("manual");
  });

  it("api key: rejects an unknown vendor + an empty key", async () => {
    const store = fakeStore();
    expect((await storeProviderApiKey(store, "nope", "k")).ok).toBe(false);
    expect((await storeProviderApiKey(store, "anthropic", "   ")).ok).toBe(false);
    expect(store.saved).toHaveLength(0);
  });

  it("api key: replaces a stored Anthropic OAuth credential when explicitly provided", async () => {
    const token: ConnectCredential = { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("oauth-held", "anthropic-oauth"), source: "login" };
    const store = fakeStore({ anthropic: token });
    expect(await storeProviderApiKey(store, "anthropic", "sk-ant-api03-NEW")).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]?.secret.reveal()).toBe("sk-ant-api03-NEW");
    expect(store.saved[0]?.authMode).toBe("apiKey");
  });

  it("/import <tool> keys names the vendors imported, then each key not stored and why", () => {
    expect(importedProviderKeysNote("codex", ["openai"], [])).toBe("imported openai from codex (values not shown)");
    expect(importedProviderKeysNote("codex", [], [])).toBe("nothing imported");
    expect(importedProviderKeysNote("codex", ["openai"], ["anthropic API key not stored: why."]))
      .toBe("imported openai from codex (values not shown). anthropic API key not stored: why.");
  });
});

/**
 * TUI-B06 (audit FR-03): `/model` lists every Connect vendor, so every one that takes a key must be able to be
 * given one in the TUI. The list was 8 hand-written vendors; picking any of the other 23 was a dead end.
 */
describe("API-key vendors (FR-03)", () => {
  // Not secret-shaped: a test value, built from parts.
  const testKey = ["test", "value", "0000"].join("-");

  it("is every Connect vendor except the keyless local servers, with its profile label", () => {
    expect([...API_KEY_VENDORS]).toEqual(CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true));
    expect(API_KEY_VENDORS).toHaveLength(39);
    expect(API_KEY_VENDORS).not.toContain("ollama");
    expect(API_KEY_VENDORS).not.toContain("lmstudio");
    expect(API_KEY_VENDOR_CHOICES.find((choice) => choice.id === "together")).toEqual({ id: "together", label: "Together AI" });
  });

  it("stores a key for a vendor past the old eight (Together AI)", async () => {
    const store = fakeStore();
    expect(await storeProviderApiKey(store, "together", testKey)).toEqual({ ok: true, vendor: "together" });
    expect(store.saved[0]).toMatchObject({ vendor: "together", authMode: "apiKey", source: "manual" });
    expect(store.saved[0]!.secret.reveal()).toBe(testKey);
    expect((await storeProviderApiKey(store, "ollama", testKey)).ok).toBe(false);
  });

  it("a /model pick asks for a key only for an unconfigured vendor that takes one", () => {
    expect(modelPickNeedsApiKey({ vendor: "together", configured: false, via: "none" })).toBe(true);
    expect(modelPickNeedsApiKey({ vendor: "openai", configured: false })).toBe(true);
    expect(modelPickNeedsApiKey({ vendor: "openai", configured: true, via: "env" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "ollama", configured: false, via: "local" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "vertex", configured: false, via: "none", credential: "service-account" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "claude-code", configured: false, via: "local", credential: "local-cli" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "local-llama", configured: false, via: "none" })).toBe(false);
    expect(modelPickNeedsApiKey(undefined)).toBe(false);
  });
});
