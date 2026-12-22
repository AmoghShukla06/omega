import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chatProviderBackendChoices,
  chatProviderBackendId,
  chatProviderCatalog,
  chatProviderCatalogEntryForBackend,
  chatProviderCredentialCheck,
  chatProviderCredentialRequired,
  chatProviderDefaultModel,
  chatProviderSmokeCredentialCheck,
  chatProviderVendor,
  parseChatProviderBackendAnswer
} from "./provider-catalog.js";

describe("chat provider catalog", () => {
  it("exposes local, gateway, and Connect backends without secret values", () => {
    const catalog = chatProviderCatalog();

    expect(catalog.map((entry) => entry.backend)).toEqual(expect.arrayContaining([
      "echo",
      "gateway",
      "vertex",
      "anthropic",
      "openai",
      "google",
      "groq",
      "openrouter",
      "xai",
      "deepseek",
      "mistral"
    ]));
    expect(catalog.every((entry) => !("apiKey" in entry) && !("secret" in entry))).toBe(true);
    expect(chatProviderBackendChoices()).toEqual(catalog.map((entry) => entry.backend));
  });

  it("canonicalizes aliases and derives defaults from the same table", () => {
    expect(chatProviderBackendId("claude")).toBe("anthropic");
    expect(chatProviderBackendId("gemini")).toBe("google");
    expect(chatProviderBackendId("offline")).toBe("echo");
    expect(chatProviderBackendId("futureagi")).toBe("gateway");
    expect(chatProviderDefaultModel("gemini")).toBe("gemini-3.5-flash-lite");
    expect(chatProviderVendor("grok")).toBe("xai");
    expect(parseChatProviderBackendAnswer("claude", "echo")).toBe("anthropic");
    expect(parseChatProviderBackendAnswer("unknown", "echo")).toBe("echo");
  });

  it("lists vertex as a built-in with the house default model, not a Connect vendor", () => {
    // Vertex is deliberately NOT a ConnectVendor (see chat/vertex-backend.ts) — it is a local
    // built-in like echo/gateway, so chatProviderVendor stays undefined for it.
    expect(chatProviderBackendId("vertex")).toBe("vertex");
    expect(chatProviderBackendId("vertex-ai")).toBe("vertex");
    expect(chatProviderBackendId("gcp-vertex")).toBe("vertex");
    expect(chatProviderDefaultModel("vertex")).toBe("gemini-3.5-flash");
    expect(chatProviderVendor("vertex")).toBeUndefined();
    expect(chatProviderCredentialRequired("vertex")).toBe(true);
    expect(chatProviderCatalogEntryForBackend("vertex")?.apiKeyEnv).toBe("GOOGLE_APPLICATION_CREDENTIALS");
  });

  it("a keyless local server (ollama, lmstudio) needs no credential: setup never says one is required", () => {
    // `omega chat --backend ollama` reaches a local Ollama with no key (connect/backend.ts tier 5); the setup
    // receipt said "credential required for ollama ... set OLLAMA_API_KEY" all the same.
    for (const backend of ["ollama", "lmstudio", "lm-studio"]) {
      expect(chatProviderCredentialRequired(backend)).toBe(false);
      expect(chatProviderCredentialCheck(backend, {})).toMatchObject({ ok: true });
      expect(chatProviderSmokeCredentialCheck(backend, {}, [])).toMatchObject({ ok: true });
    }
    expect(chatProviderCredentialCheck("ollama", {}).detail).toBe("ollama is a local server; no key needed (OLLAMA_API_KEY is optional, sent when set)");
    expect(chatProviderCredentialRequired("openai")).toBe(true);
    expect(chatProviderCredentialCheck("openai", {}).ok).toBe(false);
  });

  it("uses vendor env and stored credential metadata for setup checks", () => {
    expect(chatProviderCredentialCheck("google", { GEMINI_API_KEY: "redacted" }).detail).toBe("GEMINI_API_KEY present (value redacted)");
    expect(chatProviderCredentialCheck("google", {}).detail).toBe("GEMINI_API_KEY not present in this chat environment and no stored google credential found");
    expect(chatProviderCredentialCheck("google", {}, ["google"])).toMatchObject({
      level: "recommended",
      ok: true,
      detail: "google stored credential present (value redacted)"
    });

    expect(chatProviderSmokeCredentialCheck("openrouter", {}, ["openrouter"])).toMatchObject({
      level: "required",
      ok: true,
      detail: "openrouter stored credential present (value redacted)"
    });
    expect(chatProviderCredentialCheck("vertex", { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json" })).toMatchObject({
      ok: true,
      detail: "GOOGLE_APPLICATION_CREDENTIALS present (value redacted)"
    });
    expect(chatProviderSmokeCredentialCheck("vertex", {}, [])).toMatchObject({
      level: "required",
      ok: false,
      detail: "OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS not present and no stored vertex credential found"
    });
    expect(chatProviderSmokeCredentialCheck("gateway", {}, [])).toMatchObject({
      level: "recommended",
      ok: true
    });
  });
});

describe.each([
  ["verify", chatProviderCredentialCheck, "recommended"],
  ["smoke", chatProviderSmokeCredentialCheck, "required"]
] as const)("Vertex %s credential check", (_name, check, level) => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-catalog-"));
    file = path.join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({
      client_email: "fixture@example.invalid",
      private_key: "fake-private-key",
      project_id: "fixture-project"
    }), "utf8");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["OMEGA_VERTEX_CREDS alone", "OMEGA_VERTEX_CREDS", (file: string) => ({ OMEGA_VERTEX_CREDS: file })],
    ["OMEGA_VERTEX_CREDS before the other accounts", "OMEGA_VERTEX_CREDS", (file: string) => ({
      OMEGA_VERTEX_CREDS: file, OMEGA_VERTEX_SA: "/unused/sa.json", GOOGLE_APPLICATION_CREDENTIALS: "/unused/google.json"
    })],
    ["blank OMEGA_VERTEX_CREDS falling through to OMEGA_VERTEX_SA", "OMEGA_VERTEX_SA", (file: string) => ({
      OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: file, GOOGLE_APPLICATION_CREDENTIALS: "/unused/google.json"
    })],
    ["blank Omega variables falling through to Google credentials", "GOOGLE_APPLICATION_CREDENTIALS", (file: string) => ({
      OMEGA_VERTEX_CREDS: " ", OMEGA_VERTEX_SA: "\t", GOOGLE_APPLICATION_CREDENTIALS: file
    })]
  ])("accepts %s without a model request", (_label, selectedEnv, credentialEnv) => {
    const result = check("vertex", credentialEnv(file), []);
    expect(result).toEqual({ level, ok: true, detail: `${selectedEnv} present (value redacted)` });
    expect(result.detail).not.toContain(file);
  });

  it("rejects whitespace-only values and names every credential variable", () => {
    const result = check("vertex", {
      OMEGA_VERTEX_CREDS: " ", OMEGA_VERTEX_SA: "\t", GOOGLE_APPLICATION_CREDENTIALS: "\n"
    }, []);
    expect(result).toMatchObject({ level, ok: false });
    expect(result.detail).toContain("OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS not present");
    expect(result.next).toContain("omega setup");
  });
});
