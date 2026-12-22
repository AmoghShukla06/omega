/**
 * The CLI's OpenAI Responses routes declare `keepsTurnHints`, as the core `openai:` route does: the runtime keeps a
 * shown turn hint in the transcript and the provider sends it as a `developer` input item where it was shown, so the
 * cached `instructions` prefix stays the same from one request to the next.
 *
 * Covered: the Connect API-key route (`connect/backend.ts`), and the registry routes `resolveModelSelection` builds
 * from the shared Responses transport flags (the OpenAI API endpoint and the ChatGPT-account Codex endpoint).
 * Real resolution, no request is sent.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { resolveModelSelection } from "../providers/resolve-selection.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { resolveConnectBackend } from "./backend.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";

const KEY = ["fixture", "turn", "hints", "key"].join("-");
let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-responses-turn-hints-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const refuse = (async () => {
  throw new Error("no request is sent in this test");
}) as typeof fetch;

describe("CLI OpenAI Responses routes keep a turn's hints out of the cached instructions", () => {
  it("the Connect API-key route declares keepsTurnHints", async () => {
    const env = { HOME: dir, OMEGA_HOME: dir, OPENAI_API_KEY: KEY } as NodeJS.ProcessEnv;
    const resolved = await resolveConnectBackend({
      vendor: "openai",
      model: "gpt-5",
      env,
      store: new OmegaConnectStore({ dir: path.join(dir, "connect") }),
      fetch: refuse,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect((resolved.provider as ModelProvider).keepsTurnHints).toBe(true);
  });

  it.each([
    { endpointId: "api", modelId: "gpt-5", authMethod: "api-key" as const },
    { endpointId: "codex", modelId: "gpt-5.6-terra", authMethod: "oauth" as const },
  ])(
    "the registry $endpointId route declares keepsTurnHints",
    async ({ endpointId, modelId, authMethod }) => {
      const store = new OmegaProviderStore({ dir: path.join(dir, endpointId), env: {} });
      await store.addAccount({
        providerId: "openai",
        endpointId,
        label: endpointId,
        authMethod,
        material:
          authMethod === "oauth"
            ? { kind: "oauth", access: new RedactedSecret(`${KEY}-oauth`, "o") }
            : { kind: "api-key", secret: new RedactedSecret(KEY, "t") },
      });
      const resolution = await resolveModelSelection({
        selection: { ref: { providerId: "openai", endpointId, modelId } },
        store,
        env: {},
        fetch: refuse,
      });
      expect(resolution.ok).toBe(true);
      if (!resolution.ok) return;
      expect(resolution.provider.keepsTurnHints).toBe(true);
    },
  );
});
