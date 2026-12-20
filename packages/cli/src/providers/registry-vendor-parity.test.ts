import { describe, it, expect } from "vitest";
import { builtinModelRegistry } from "@omega/core";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/backend.js";
import { MODELS_DEV_VENDOR_MAP } from "../connect/models-dev.js";

/**
 * The registry is only a single source of truth if it AGREES with the table it replaces.
 *
 * `VENDOR_PROFILES` still drives `resolveConnectBackend`, so for as long as both exist, a base URL
 * or a default model that differs between them is a silent routing bug: `--backend groq` and
 * `--model groq/openai/gpt-oss-20b` would hit different endpoints. This test makes that
 * impossible to introduce without noticing.
 */
describe("the registry and the Connect vendor table cannot drift", () => {
  const registry = builtinModelRegistry();
  // openai-chatgpt is a ChatGPT subscription sign-in for OpenAI's own registry route: resolveConnectBackend
  // maps it to "openai", so it has no registry provider of its own.
  const REGISTRY_VENDORS = CONNECT_VENDORS.filter((vendor) => vendor !== "openai-chatgpt");

  it("covers every Connect vendor, and adds nothing that Connect does not know except Vertex", () => {
    const registryProviders = registry.listProviders().map((provider) => provider.id).sort();
    expect(registryProviders).toEqual([...REGISTRY_VENDORS].sort());
  });

  for (const vendor of REGISTRY_VENDORS) {
    const profile = VENDOR_PROFILES[vendor];
    it(`${vendor}: base URL, default model, model env, aliases and keyless all match`, () => {
      const endpoint = registry.endpoint(vendor, "api");
      expect(endpoint, `${vendor} has no "api" endpoint in the registry`).toBeDefined();
      if (endpoint === undefined) return;
      expect(endpoint.defaultModel).toBe(profile.defaultModel);
      expect(endpoint.modelEnv).toBe(profile.modelEnv);
      if (profile.baseUrl !== undefined) {
        expect(endpoint.baseUrl).toBe(profile.baseUrl);
      }

      const provider = registry.provider(vendor);
      expect([...(provider?.aliases ?? [])].sort()).toEqual([...(profile.aliases ?? [])].sort());
      expect(provider?.keyless === true).toBe(profile.keyless === true);
      const envVar = provider?.authMethods.find((method) => method.envVar !== undefined)?.envVar;
      expect(envVar).toBe(profile.apiKeyEnv);
    });

    it(`${vendor}: the transport matches the Connect provider kind`, () => {
      const endpoint = registry.endpoint(vendor, "api");
      const expected =
        profile.kind === "anthropic"
          ? "anthropic-messages"
          : profile.kind === "openai-responses"
            ? "responses"
            : "chat-completions";
      expect(endpoint?.transport).toBe(expected);
    });
  }

  it("uses the same models.dev provider ids Connect already maps", () => {
    for (const [vendor, catalogId] of Object.entries(MODELS_DEV_VENDOR_MAP)) {
      const provider = registry.provider(vendor);
      expect(provider?.catalogProviderId, `${vendor} catalog id`).toBe(catalogId);
    }
  });

  it("adds the Vertex route as a SECOND google endpoint, not as a new vendor", () => {
    // The house default (`gemini-3.5-flash` on Vertex) had no Connect vendor at all, which is why no
    // user could select it. It arrives as an endpoint so the vendor list stays exactly as it was.
    expect([...registry.endpointIds("google")].sort()).toEqual(["api", "vertex"]);
    expect(CONNECT_VENDORS).not.toContain("vertex");
    const vertex = registry.endpoint("google", "vertex");
    expect(vertex?.transport).toBe("vertex-gemini-stream");
    expect(vertex?.defaultModel).toBe("gemini-3.5-flash");
    expect(vertex?.authMethods).toEqual(["service-account"]);
  });

  it("keeps the Codex allowlist identical to the one Connect enforces", async () => {
    const { CODEX_SUPPORTED_MODELS } = await import("../connect/backend.js");
    expect(registry.endpoint("openai", "codex")?.modelAllowlist).toEqual(CODEX_SUPPORTED_MODELS);
  });
});
