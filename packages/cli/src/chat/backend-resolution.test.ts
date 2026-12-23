import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest } from "@omega/core";
import { markTestFetch } from "@omega/core/testing";
import { vertexCredentialPresent } from "./vertex-backend.js";
import { resolveBackendProvider } from "../backend-provider.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as modelsDev from "../connect/models-dev.js";
import {
  KEYLESS_FALLBACK_NOTICE,
  KEYLESS_FALLBACK_SCRIPT_NOTICE,
  extractUnknownModelLine,
  formatModelWithoutBackendMessage,
  formatUnknownModelMessage,
  isUnknownModelResolutionMessage,
  resolveChatBackend,
} from "./backend-resolution.js";
import type { ChatCommandIo } from "./types.js";
import { VENDOR_PROFILES } from "../connect/backend.js";
import { OmegaConnectStore } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

// Hermetic: the implicit echo fallback looks for a STORED credential (F-096), so point OMEGA_HOME at an
// empty dir rather than letting it read the developer's real ~/.omega/connect.json.
const EMPTY_OMEGA_HOME = mkdtempSync(path.join(tmpdir(), "omega-backend-resolution-empty-home-"));
const io: ChatCommandIo = { env: { OMEGA_HOME: EMPTY_OMEGA_HOME } as NodeJS.ProcessEnv };
afterAll(() => {
  rmSync(EMPTY_OMEGA_HOME, { recursive: true, force: true });
});

// Some cases spy on process.stderr (the house-default disclosure channel); never leak a spy across tests.
afterEach(() => {
  vi.restoreAllMocks();
});

/** Echo only reads `messages`; the rest of the request envelope is irrelevant to this contract. */
const request = {
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
} as unknown as ModelRequest;

async function reply(args: readonly string[]): Promise<{ content: string; keylessFallback: boolean }> {
  const resolved = await resolveChatBackend(io, args);
  if (!resolved.ok) {
    throw new Error(`expected an ok resolution, got: ${resolved.message}`);
  }
  const response = await resolved.provider.generate(request);
  const content = typeof response.content === "string" ? response.content : "";
  return { content, keylessFallback: resolved.keylessFallback === true };
}

describe("resolveChatBackend echo contract (implicit fallback vs explicit echo)", () => {
  it("IMPLICIT keyless fallback: the reply identifies the offline echo and the login path", async () => {
    const r = await reply([]);
    expect(r.keylessFallback).toBe(true);
    expect(r.content).toBe(`${KEYLESS_FALLBACK_NOTICE}\nEcho: hi`);
    expect(r.content).toContain("Offline echo only");
    expect(r.content).toContain("/login");
  });

  it("EXPLICIT --backend echo stays byte-identical (no notice) — harnesses depend on it", async () => {
    const r = await reply(["--backend", "echo"]);
    expect(r.keylessFallback).toBe(false);
    expect(r.content).toBe("Echo: hi");
  });

  it("explicit echo aliases (config-injected --backend) also stay byte-identical", async () => {
    // Project config backends arrive as `--backend <value>` via augmentArgsWithConfig, so an
    // explicit `backend: "echo"` config never gains the notice either.
    const local = await reply(["--backend", "local"]);
    expect(local.content).toBe("Echo: hi");
  });

  // F-096: `omega login groq --api-key` printed "Backend ready: groq", then bare `omega chat` still said
  // "No AI model is connected yet — type /login". With a credential STORED, the notice must say what is
  // actually going on (echo because no --backend was given) and name the backend flag that uses it.
  it("IMPLICIT fallback with a stored vendor credential: the notice names --backend <vendor>, not 'no model connected'", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-keyless-stored-"));
    try {
      await new OmegaConnectStore({ dir: home }).setCredential({
        vendor: "groq",
        authMode: "apiKey",
        secret: new RedactedSecret("gsk-test-STOREDkey", "groq-apiKey"),
        source: "manual"
      });
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.keylessFallback).toBe(true); // still the offline echo — nothing was switched on
      const response = await resolved.provider.generate(request);
      const content = typeof response.content === "string" ? response.content : "";
      expect(content).toContain("omega chat --backend groq");
      expect(content).toContain("offline echo");
      expect(content).not.toContain("No AI model is connected yet");
      expect(content).not.toContain("STOREDkey");
      expect(content.endsWith("\nEcho: hi")).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // TUI-B06 (audit FR-05, run s47-envkey-ask-80): with OPENAI_API_KEY set, the setup recap found the key and the
  // first reply then said "No AI model is connected yet". The notice now names the variable the way the stored
  // one names the credential: the value is never printed.
  it("IMPLICIT fallback with a vendor key in the environment: the notice names the variable and --backend <vendor>", async () => {
    const value = ["sk", "dummy", "not", "a", "real", "key", "0000"].join("-");
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: EMPTY_OMEGA_HOME, OPENAI_API_KEY: value } as NodeJS.ProcessEnv }, []);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.keylessFallback).toBe(true);
    const response = await resolved.provider.generate(request);
    expect(response.content).toBe(
      "Using offline echo (no --backend given). Found OPENAI_API_KEY in the environment: run `omega chat --backend openai` to use it.\nEcho: hi"
    );
    expect(String(response.content)).not.toContain(value);
  });

  it("a local server's key variable is not a reason to name it (it needs no key), and a blank value is no key", async () => {
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: EMPTY_OMEGA_HOME, OLLAMA_API_KEY: "local", GROQ_API_KEY: "  " } as NodeJS.ProcessEnv }, []);
    if (!resolved.ok) throw new Error(resolved.message);
    expect((await resolved.provider.generate(request)).content).toBe(`${KEYLESS_FALLBACK_NOTICE}\nEcho: hi`);
  });

  it("a store that cannot be read keeps the generic notice (never fails the start)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-keyless-badstore-"));
    try {
      writeFileSync(path.join(home, "connect.json"), "{ not json", { mode: 0o600 });
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      const response = await resolved.provider.generate(request);
      expect(response.content).toBe(`${KEYLESS_FALLBACK_NOTICE}\nEcho: hi`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a named model never runs on the keyless echo fallback (punch R7)", () => {
  it("--model auto with no configured vendor is refused instead of falling back to echo", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-auto-no-vendor-"));
    try {
      const resolved = await resolveChatBackend(
        { env: { OMEGA_HOME: home, HOME: home } as NodeJS.ProcessEnv },
        ["--model", "auto"]
      );
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.message).toMatch(/--model auto/i);
        expect(resolved.message).toMatch(/configured vendor/i);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--model with no backend anywhere is refused, naming --backend", async () => {
    const resolved = await resolveChatBackend(io, ["--json", "--model", "gpt-4o-mini"]);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error("expected a refusal");
    expect(resolved.message).toBe(formatModelWithoutBackendMessage("gpt-4o-mini"));
    expect(resolved.message).toContain("--backend <vendor>");
  });

  it("--model echo (or its aliases local and offline) stays byte-identical and quiet", async () => {
    for (const model of ["echo", "local", "offline"]) {
      const r = await reply(["--model", model]);
      expect(r.keylessFallback, model).toBe(false);
      expect(r.content, model).toBe("Echo: hi");
    }
  });

  it("--json without a model refuses before the echo provider can answer", async () => {
    const resolved = await resolveChatBackend(io, ["--json"], { keylessScriptRefusal: true });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error("expected a non-interactive refusal");
    expect(resolved.message).toBe(KEYLESS_FALLBACK_SCRIPT_NOTICE);
    expect(resolved.message).toContain("omega login <vendor> --api-key");
    expect(resolved.message).toContain("omega chat --backend <vendor>");
  });

  it("a one-shot without a model refuses, and piped input without --json keeps the labelled echo", async () => {
    const oneShot = await resolveChatBackend({ ...io, isTty: false, oneShot: true }, [], { keylessScriptRefusal: true });
    expect(oneShot.ok).toBe(false);
    if (oneShot.ok) throw new Error("expected a one-shot refusal");
    expect(oneShot.message).toBe(KEYLESS_FALLBACK_SCRIPT_NOTICE);
    // Keyless slash commands in a piped session (`printf '/realtime\n' | omega chat`) still need a session.
    const piped = await resolveChatBackend({ ...io, isTty: false }, [], { keylessScriptRefusal: true });
    expect(piped.ok).toBe(true);
    if (!piped.ok) throw new Error(piped.message);
    expect(piped.keylessFallback).toBe(true);
  });

  it("callers that do not opt in (the TUI, other commands) keep the labelled offline echo", async () => {
    const resolved = await resolveChatBackend({ ...io, isTty: false }, ["--json"]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw new Error(resolved.message);
    expect(resolved.keylessFallback).toBe(true);
  });
});

describe("bare Connect backends inherit the selected route's media gates", () => {
  it("keeps ordinary --backend kimi text-only when its catalog model proves no media inputs", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-kimi-capabilities-"));
    const model = VENDOR_PROFILES.moonshot.defaultModel;
    try {
      writeFileSync(
        path.join(home, "models-dev.json"),
        JSON.stringify({
          fetchedAt: Date.now(),
          api: {
            moonshotai: {
              id: "moonshotai",
              models: {
                [model]: {
                  id: model,
                  attachment: false,
                  modalities: { input: ["text"], output: ["text"] }
                }
              }
            }
          }
        })
      );

      const resolved = await resolveChatBackend({
        env: {
          OMEGA_HOME: home,
          MOONSHOT_API_KEY: "test-moonshot-key"
        } as NodeJS.ProcessEnv
      }, ["--backend", "kimi"]);

      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      expect(resolved.model).toBe(model);
      expect(resolved.provider.route).toMatchObject({
        providerId: "moonshot",
        endpointId: "api",
        modelId: model
      });
      expect(resolved.provider.supports).toEqual(["text"]);
      for (const capability of ["visionInput", "audioInput", "videoInput", "fileInput"] as const) {
        expect(resolved.provider.capabilities?.[capability].value).toBe("no");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("--model validation against the provider catalog", () => {
  // The catalog gate is asserted on a FIXED-CATALOG provider (groq). It deliberately is NOT asserted
  // on openrouter any more: openrouter proxies hundreds of models that change continuously, so it is
  // exempt from catalog validation by design (see PASSTHROUGH_PROVIDERS). The exemption has its own
  // test below — moving these cases to groq keeps the typo protection covered instead of dropping it.
  function catalogHome(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-catalog-home-"));
    writeFileSync(path.join(dir, "groq.key"), "gsk-test");
    writeFileSync(
      path.join(dir, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: {
          groq: {
            id: "groq",
            models: {
              "openai/gpt-oss-20b": { id: "openai/gpt-oss-20b" },
              "llama-3.1-8b-instant": { id: "llama-3.1-8b-instant" }
            }
          }
        }
      })
    );
    return dir;
  }

  it("does not gate --model on the 13-model built-in list when no models.dev snapshot is cached (red-team F5)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-nosnap-"));
    try {
      const resolved = await resolveChatBackend(
        { env: { OMEGA_HOME: home, OPENAI_API_KEY: "sk-test-not-real-0000000000000000" } as NodeJS.ProcessEnv },
        ["--backend", "openai", "--model", "gpt-4.1"]
      );
      expect(resolved.ok, JSON.stringify(resolved)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a bare --model typo on a catalog-known provider is refused legibly (not silently ignored)", async () => {
    const home = catalogHome();
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "groq", "--model", "no-such-model-xyz"
    ]);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.message).toContain('Unknown model "no-such-model-xyz"');
      expect(resolved.message).toContain("groq");
      expect(resolved.message).toContain("/model");
      expect(resolved.message).toContain("omega models");
      expect(resolved.message).toContain("drop --model");
    }
  });

  it("with no fetched catalog (a fresh install) a model the vendor serves is never refused by the small builtin list", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-nocatalog-home-"));
    writeFileSync(path.join(home, "openai.key"), "sk-test");
    const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
    for (const model of ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "any-model-the-vendor-serves"]) {
      const resolved = await resolveChatBackend({ env }, ["--backend", "openai", "--model", model]);
      expect(resolved.ok, model).toBe(true);
    }
  });

  it("a Codex-account model models.dev never lists (gpt-6-luna) resolves on the openai OAuth backend", async () => {
    // Measured 2026-09-23: `--model gpt-6-luna` failed TUI startup with `Unknown model` while the
    // same Codex credential generated and streamed on it. The Codex backend's list decides there.
    const home = mkdtempSync(path.join(tmpdir(), "omega-codex-model-home-"));
    const codexHome = mkdtempSync(path.join(tmpdir(), "omega-codex-cache-"));
    try {
      const store = new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv });
      await store.setCredential({
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret("oai-oauth-tok", "openai-oauth"),
        source: "login"
      });
      writeFileSync(
        path.join(home, "models-dev.json"),
        JSON.stringify({ fetchedAt: 1, api: { openai: { id: "openai", models: { "gpt-5.6-terra": { id: "gpt-5.6-terra" } } } } })
      );
      writeFileSync(
        path.join(codexHome, "models_cache.json"),
        JSON.stringify({ models: [{ slug: "gpt-7-nova", visibility: "list", priority: 1 }] })
      );
      const env = { OMEGA_HOME: home, CODEX_HOME: codexHome } as NodeJS.ProcessEnv;
      const luna = await resolveChatBackend({ env }, ["--backend", "openai", "--model", "gpt-6-luna"]);
      expect(luna.ok).toBe(true);
      const cached = await resolveChatBackend({ env }, ["--backend", "openai", "--model", "gpt-7-nova"]);
      expect(cached.ok).toBe(true);
      const typo = await resolveChatBackend({ env }, ["--backend", "openai", "--model", "gpt-9-typo"]);
      expect(typo.ok).toBe(false);
      if (!typo.ok) expect(typo.message).toContain('Unknown model "gpt-9-typo"');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it("a real catalog model still resolves (bare id)", async () => {
    const home = catalogHome();
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "groq", "--model", "openai/gpt-oss-20b"
    ]);
    expect(resolved.ok).toBe(true);
  });

  it("a model `omega models` lists (bundled snapshot) resolves on a fresh install with no models.dev cache", async () => {
    // Found by the terminal-agent acceptance lane: with a stored OpenAI key and no models.dev cache,
    // `--model gpt-4.1` was refused as "not available on openai" although `omega models` lists it.
    const home = mkdtempSync(path.join(tmpdir(), "omega-fresh-home-"));
    try {
      writeFileSync(path.join(home, "openai.key"), "sk-test");
      for (const model of ["gpt-4.1", "gpt-4o"]) {
        const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
          "--backend", "openai", "--model", model
        ]);
        expect(resolved.ok, model).toBe(true);
      }
      // Without a fetched catalog nothing is refused (the vendor's own 404 names a typo); a fetched catalog
      // refuses one, as the Codex-account case above shows.
      const typo = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
        "--backend", "openai", "--model", "gpt-9-typo"
      ]);
      expect(typo.ok).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a PASSTHROUGH provider is exempt: an id the snapshot has never heard of still resolves", async () => {
    // Measured against the real 353-entry openrouter snapshot: strict validation rejected
    // `meta-llama/llama-3.3-70b-instruct:free`, a model that routes fine. A proxy's live model set
    // always runs ahead of any pinned catalog, so for openrouter the catalog must never be a gate.
    const home = mkdtempSync(path.join(tmpdir(), "omega-passthrough-home-"));
    writeFileSync(path.join(home, "openrouter.key"), "sk-or-test");
    writeFileSync(
      path.join(home, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: { openrouter: { id: "openrouter", models: { "openai/gpt-4o-mini": { id: "openai/gpt-4o-mini" } } } }
      })
    );
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "openrouter", "--model", "nvidia/nemotron-3-ultra-550b-a55b:free"
    ]);
    expect(resolved.ok).toBe(true);
  });

  it("no catalog cache → no validation (offline/builtin keeps today's behaviour)", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-nocatalog-home-"));
    writeFileSync(path.join(home, "groq.key"), "gsk-test");
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "groq", "--model", "anything-goes-xyz"
    ]);
    expect(resolved.ok).toBe(true);
  });
});

describe("a --model shorthand is checked against the catalog as the id it names", () => {
  // A models.dev cache is a fixture file under a fresh OMEGA_HOME; nothing is fetched. The key files hold a fixture
  // built from constants, which must never reach a refusal. At 5761599db the check read the TYPED name, so with a
  // cache present `--model fable` was refused though Connect runs it as claude-fable-5-1.
  const FIXTURE_KEY = ["fixture", "catalog", "credential"].join("-");
  function shorthandHome(anthropicIds: readonly string[]): string {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-shorthand-catalog-"));
    writeFileSync(path.join(dir, "anthropic.key"), FIXTURE_KEY);
    writeFileSync(path.join(dir, "openai.key"), FIXTURE_KEY);
    writeFileSync(path.join(dir, "groq.key"), FIXTURE_KEY);
    const models = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, { id }]));
    writeFileSync(
      path.join(dir, "models-dev.json"),
      JSON.stringify({
        fetchedAt: 1,
        api: {
          anthropic: { id: "anthropic", models: models(anthropicIds) },
          openai: { id: "openai", models: models(["gpt-5.5", "gpt-4o", "gpt-4o-mini"]) },
          groq: { id: "groq", models: models(["openai/gpt-oss-20b"]) }
        }
      })
    );
    return dir;
  }
  const FULL_ANTHROPIC = ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"];

  async function launch(home: string, backend: string, model: string) {
    return await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, ["--backend", backend, "--model", model]);
  }

  it("--model fable and the other shorthands launch on their canonical ids (fable, opus, gpt5 and 4o were refused at 5761599db)", async () => {
    const home = shorthandHome(FULL_ANTHROPIC);
    try {
      for (const [backend, typed, canonical] of [
        ["anthropic", "fable", "claude-fable-5-1"],
        ["anthropic", "FABLE", "claude-fable-5-1"],
        ["anthropic", "opus", "claude-opus-5-5"],
        ["openai", "gpt5", "gpt-5.5"],
        ["openai", "4o", "gpt-4o"],
        ["openai", "GPT-4O", "gpt-4o"],
        // `gpt-5` is a real OpenAI id the builtin registry lists, so the typed-name check passed it at 5761599db too;
        // it is pinned here because the launch runs the id the shorthand names.
        ["openai", "gpt-5", "gpt-5.5"]
      ] as const) {
        const resolved = await launch(home, backend, typed);
        // Soft, so a failing run names every shorthand that fails, not only the first.
        expect.soft(resolved.ok, `${backend} --model ${typed}: ${JSON.stringify(resolved)}`).toBe(true);
        if (resolved.ok) expect.soft(resolved.model, typed).toBe(canonical);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("control: an unknown name is still refused, as typed, with the existing suggestions", async () => {
    const home = shorthandHome(FULL_ANTHROPIC);
    try {
      for (const [backend, typed] of [["anthropic", "fabel"], ["openai", "gpt-9-typo"]] as const) {
        const resolved = await launch(home, backend, typed);
        expect(resolved.ok, typed).toBe(false);
        if (!resolved.ok) {
          expect(resolved.message).toBe(formatUnknownModelMessage(typed, backend));
          expect(resolved.message).toContain("drop --model");
          expect(resolved.message).toContain("/model");
          expect(resolved.message).toContain("omega models");
          expect(resolved.message).not.toContain(FIXTURE_KEY);
          expect(extractUnknownModelLine(resolved.message)).toBe(`Unknown model "${typed}" for provider "${backend}"`);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("control: a full id launches unchanged", async () => {
    const home = shorthandHome(FULL_ANTHROPIC);
    try {
      // The last row is the bare form of an id the catalog lists only with its vendor prefix.
      for (const [backend, id] of [["anthropic", "claude-fable-5-1"], ["anthropic", "claude-opus-4-8"], ["openai", "gpt-5.5"], ["groq", "gpt-oss-20b"]] as const) {
        const resolved = await launch(home, backend, id);
        expect(resolved.ok, id).toBe(true);
        if (resolved.ok) expect(resolved.model).toBe(id);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a shorthand whose id the catalog lacks is refused naming that id and the shorthand typed", async () => {
    // Simulate a catalog (both disk cache and bundled fallback) that omits claude-fable-5-1 so `fable` is refused.
    const spy = vi.spyOn(modelsDev, "catalogModelIdsForVendor").mockReturnValue(["claude-opus-4-8"]);
    const home = shorthandHome(["claude-opus-4-8"]);
    try {
      const resolved = await launch(home, "anthropic", "fable");
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.message).toContain('Unknown model "claude-fable-5-1" for provider "anthropic" (the shorthand "fable" names it).');
        expect(resolved.message).toContain("drop --model");
        expect(resolved.message).not.toContain(FIXTURE_KEY);
        expect(isUnknownModelResolutionMessage(resolved.message)).toBe(true);
        // Lead ruling 266 (the -e verify's LOW-1): the lifted line keeps the shorthand clause, so the text start names both.
        expect(extractUnknownModelLine(resolved.message)).toBe('Unknown model "claude-fable-5-1" for provider "anthropic" (the shorthand "fable" names it)');
      }
    } finally {
      spy.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("an explicit --backend is the only vendor contacted", () => {
  // REGRESSION GUARD for a data-routing defect, not a cosmetic one. Before this, the canonical
  // `<provider>/<model>` parser claimed the route from a slash in the MODEL string and silently threw
  // away the backend the operator named. Measured: `--backend deepseek --model anthropic/claude-3-5-
  // sonnet-20241022` sent the prompt to api.anthropic.com. `--backend` is a statement about where the
  // user's text is allowed to go, so a vendor swap behind their back is the bug worth pinning.
  function homeWith(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-backend-wins-"));
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), body);
    }
    return dir;
  }

  it("does NOT contact the vendor named in --model when --backend names a different one", async () => {
    // Only an anthropic key exists. If the backend were still hijacked, resolution would SUCCEED on
    // anthropic; a deepseek-credential complaint is the proof that nothing anthropic-bound happened.
    const home = homeWith({ "anthropic.key": "sk-ant-test" });
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "deepseek", "--model", "anthropic/claude-3-5-sonnet-20241022"
    ]);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.message.toLowerCase()).toContain("deepseek");
      expect(resolved.message.toLowerCase()).not.toContain("anthropic");
    }
  });

  it("keeps a vendor-prefixed id ON the requested backend (openrouter ids are natively vendor/model)", async () => {
    const home = homeWith({ "openrouter.key": "sk-or-test" });
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "openrouter", "--model", "openai/gpt-4o-mini"
    ]);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      // The FULL id must survive: openrouter routes on `openai/gpt-4o-mini`, not on `gpt-4o-mini`.
      expect(resolved.model).toBe("openai/gpt-4o-mini");
    }
  });

  it("reads --backend= and --model= as explicit selections", async () => {
    const home = homeWith({ "openrouter.key": "sk-or-test" });
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend=openrouter", "--model=openai/gpt-4o-mini"
    ]);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.model).toBe("openai/gpt-4o-mini");
    }
  });

  it("leaves canonical resolution untouched when no --backend is named", async () => {
    const home = homeWith({ "openrouter.key": "sk-or-test" });
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--model", "openrouter/openai/gpt-4o-mini"
    ]);
    expect(resolved.ok).toBe(true);
  });

  it("agreeing --backend and --model still resolve canonically", async () => {
    const home = homeWith({ "openrouter.key": "sk-or-test" });
    const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home } as NodeJS.ProcessEnv }, [
      "--backend", "openrouter", "--model", "openrouter/openai/gpt-4o-mini"
    ]);
    expect(resolved.ok).toBe(true);
  });
});

describe("unknown-model copy helpers", () => {
  it("extracts the catalog-miss clause out of a startup-auth dump", () => {
    const dump = [
      "setup required: setup-required",
      '    detail        Unknown model "gpt-9" for provider "openai". Fix: drop --model',
      "    exact next    /login --json"
    ].join("\n");
    expect(isUnknownModelResolutionMessage(dump)).toBe(true);
    expect(extractUnknownModelLine(dump)).toBe('Unknown model "gpt-9" for provider "openai"');
    expect(isUnknownModelResolutionMessage("No credential for openrouter")).toBe(false);
  });

  it("formatUnknownModelMessage names the miss and the unstuck path", () => {
    const text = formatUnknownModelMessage("no-such-model-xyz", "openrouter");
    expect(text).toContain('Unknown model "no-such-model-xyz"');
    expect(text).toContain("openrouter");
    expect(text).toContain("/model");
    expect(text).toContain("omega models");
  });
});

describe("--backend bedrock", () => {
  const model = "amazon.nova-lite-v1:0";
  const args = ["--backend", "bedrock", "--model", model];
  // Placeholders: every call goes to the injected fetch, never to AWS.
  const env = {
    OMEGA_HOME: EMPTY_OMEGA_HOME,
    AWS_BEARER_TOKEN_BEDROCK: "placeholder-bedrock-token",
    AWS_REGION: "us-east-1",
    OMEGA_MODEL_RETRY: "off"
  } as NodeJS.ProcessEnv;
  function recordingFetch(): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const impl = (async (url: string | URL) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;
    return { fetch: markTestFetch(impl), urls };
  }

  it("chat builds the core bedrock route and sends through the injected fetch", async () => {
    const recorder = recordingFetch();
    const chat = await resolveChatBackend({ env, fetch: recorder.fetch }, args);
    expect(chat.ok, chat.ok ? undefined : chat.message).toBe(true);
    if (!chat.ok) return;
    expect(chat.provider.id).toBe(`bedrock:${model}`);
    await chat.provider.generate(request).catch(() => undefined); // the fake answer is not a Converse body
    expect(recorder.urls.length).toBeGreaterThan(0);
    expect(recorder.urls.every((url) => url.startsWith("https://bedrock-runtime.us-east-1.amazonaws.com/model/"))).toBe(true);
  });

  it("other commands still get the same bedrock provider", async () => {
    const line = await resolveBackendProvider(args, env);
    expect(line.ok, line.ok ? undefined : line.message).toBe(true);
    if (!line.ok) return;
    expect(line.provider.id).toBe(`bedrock:${model}`);
    // omega web runs its agent on `model ?? provider.id`, which must be the id the provider registers under.
    expect(line.model ?? line.provider.id).toBe(line.provider.id);
  });

  it.each([["0", 1], ["1", 2]])("--max-retries %s sends a refused call %i time(s)", async (retries, sent) => {
    let calls = 0;
    const refusing = markTestFetch((async () => {
      calls += 1;
      return new Response(JSON.stringify({ message: "Too many requests" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "0" } });
    }) as unknown as typeof fetch);
    const { OMEGA_MODEL_RETRY: _off, ...retrying } = env;
    const chat = await resolveChatBackend({ env: retrying as NodeJS.ProcessEnv, fetch: refusing }, [...args, "--max-retries", retries]);
    expect(chat.ok, chat.ok ? undefined : chat.message).toBe(true);
    if (!chat.ok) return;
    await expect(chat.provider.generate(request)).rejects.toThrow(/429/);
    expect(calls).toBe(sent);
  });

  it("without --model, says to pass one", async () => {
    const chat = await resolveChatBackend({ env }, ["--backend", "bedrock"]);
    expect(chat.ok).toBe(false);
    if (chat.ok) return;
    expect(chat.message).toContain("pass --model <id>");
    expect(chat.message).not.toContain("unknown custom provider");
  });

  it("a custom provider named bedrock is still used ahead of the core route", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-bedrock-custom-"));
    const file = path.join(dir, "providers.json");
    writeFileSync(file, JSON.stringify({ providers: [{ id: "bedrock", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKeyEnv: "BEDROCK_PROXY_KEY", defaultModel: model }] }));
    try {
      const recorder = recordingFetch();
      const chat = await resolveChatBackend({ env: { ...env, OMEGA_PROVIDERS_FILE: file, BEDROCK_PROXY_KEY: "placeholder" }, fetch: recorder.fetch }, args);
      expect(chat.ok, chat.ok ? undefined : chat.message).toBe(true);
      if (!chat.ok) return;
      expect(chat.provider.id).not.toBe(`bedrock:${model}`);
      await chat.provider.generate(request).catch(() => undefined);
      expect(recorder.urls.length).toBeGreaterThan(0);
      expect(recorder.urls.every((url) => url.startsWith("http://127.0.0.1:9/v1"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("--backend vertex", () => {
  it("no longer falls through to the custom-provider path (BLOCKER 1: 'unknown custom provider: vertex')", async () => {
    const resolved = await resolveChatBackend({ env: {} as NodeJS.ProcessEnv }, ["--backend", "vertex"]);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) throw new Error("unreachable");
    expect(resolved.message.toLowerCase()).not.toContain("unknown custom provider");
    expect(resolved.message).toContain("GOOGLE_APPLICATION_CREDENTIALS");
  });

  it.each(["creds-only", "blank-creds"])("--backend vertex resolves %s from a fake key without a model request", async (credentialCase) => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "omega-vertex-dispatch-"));
    try {
      const file = path.join(dir, "sa.json");
      writeFileSync(file, JSON.stringify({
        client_email: "omega-vertex@my-gcp-project.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
        project_id: "my-gcp-project"
      }), "utf8");
      const resolved = await resolveChatBackend(
        { env: credentialCase === "creds-only"
          ? { OMEGA_VERTEX_CREDS: file }
          : { OMEGA_VERTEX_CREDS: " \t ", OMEGA_VERTEX_SA: file } },
        ["--backend", "vertex"]
      );
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.model).toBe("gemini-3.5-flash");
      expect(resolved.provider.id).toBe("vertex:gemini-3.5-flash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the house model is the default when its credential is present", () => {
  // THE DEFECT, measured on a TRUE cold start — clean workspace, clean HOME, a valid service account in
  // the environment, nothing else configured: `resolveChatBackend` fell all the way through to the keyless
  // ECHO provider. A new user holding correct credentials for this deployment's own model got a fake
  // backend that echoes their words back — worse than an error, because it looks like it works. (In a
  // workspace carrying a stale chat.config.json it failed differently, with "no working openai sign-in",
  // telling them to configure a vendor they had not chosen.)
  //
  // The end-to-end proof is necessarily live, because resolving vertex means reading a real service-account
  // key: with GOOGLE_APPLICATION_CREDENTIALS pointed at a real key and no other configuration, a cold start
  // now answers on `vertex:gemini-3.5-flash` over `vertex.gemini.native`. What is asserted HERE is the part
  // that is deterministic offline: the gate that decides whether to try at all, and the rule that it never
  // overrides a choice somebody actually made.

  it("gates on a NAMED credential, without reading the filesystem", () => {
    expect(vertexCredentialPresent({} as NodeJS.ProcessEnv)).toBe(false);
    expect(vertexCredentialPresent({ GOOGLE_APPLICATION_CREDENTIALS: "   " } as NodeJS.ProcessEnv)).toBe(false);
    expect(vertexCredentialPresent({ GOOGLE_APPLICATION_CREDENTIALS: "/k.json" } as NodeJS.ProcessEnv)).toBe(true);
    expect(vertexCredentialPresent({ OMEGA_VERTEX_SA: "/k.json" } as NodeJS.ProcessEnv)).toBe(true);
  });

  it("never overrides a backend the caller named", async () => {
    const stderr = captureStderr();
    const io = { env: { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/x.json" } } as never;
    const resolved = await resolveChatBackend(io, ["--backend", "echo"]);
    expect(resolved.ok).toBe(true);
    expect(stderr.text()).not.toMatch(/Vertex/);
  });

  it("falls THROUGH when the named credential cannot be read, rather than failing the start", async () => {
    // Present-but-unreadable is somebody else's misconfiguration to report: the operator should get the
    // ordinary remediation for whatever they actually set up, not a vertex error they never asked for.
    const stderr = captureStderr();
    const home = mkdtempSync(path.join(tmpdir(), "omega-house-unreadable-"));
    try {
      const io = {
        env: { OMEGA_HOME: home, GOOGLE_APPLICATION_CREDENTIALS: "/tmp/definitely-not-a-key-file.json" }
      } as never;
      const resolved = await resolveChatBackend(io, []);
      expect(resolved.ok).toBe(true);
      // Nothing was routed to Vertex, so nothing may claim it was.
      expect(stderr.text()).not.toMatch(/Vertex/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** Capture everything written to process.stderr for one test (restored by the afterEach below). */
function captureStderr(): { text: () => string } {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { text: () => lines.join("") };
}

describe("F-004: the implicit Vertex house default is disclosed, never silent", () => {
  // THE HAZARD: with OMEGA_VERTEX_SA or an ambient GOOGLE_APPLICATION_CREDENTIALS set and no backend
  // named, `omega chat` routed every turn to Vertex Gemini — billing the operator's Google Cloud
  // project — with no notice. The route stays (a product decision); it now says so, once, on stderr (so
  // `--json` stdout stays machine-readable), naming the credential variable (never its value), the
  // billed project, and the offline escape hatch.
  function saFile(projectId: string): { dir: string; file: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-house-notice-"));
    const file = path.join(dir, "sa.json");
    writeFileSync(file, JSON.stringify({
      client_email: `omega-vertex@${projectId}.iam.gserviceaccount.com`,
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
      project_id: projectId
    }), "utf8");
    return { dir, file };
  }

  it.each([false, true])("discloses the OMEGA_VERTEX_CREDS account and billed project (other credentials set: %s)", async (otherCredentials) => {
    const { dir, file } = saFile("creds-project");
    const stderr = captureStderr();
    try {
      const lower = path.join(dir, "lower.json");
      writeFileSync(lower, JSON.stringify({ client_email: "other@example.com", private_key: "fake", project_id: "other-project" }));
      const resolved = await resolveChatBackend({ env: {
        OMEGA_HOME: dir,
        OMEGA_VERTEX_CREDS: file,
        ...(otherCredentials ? { OMEGA_VERTEX_SA: lower, GOOGLE_APPLICATION_CREDENTIALS: lower } : {})
      } }, []);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.provider.id).toBe("vertex:gemini-3.5-flash");
      expect(stderr.text()).toContain("because OMEGA_VERTEX_CREDS is set");
      expect(stderr.text()).toContain('"creds-project"');
      expect(stderr.text()).not.toContain("other-project");
      expect(stderr.text()).not.toContain(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("OMEGA_VERTEX_SA + no --backend: resolves Vertex AND writes one notice naming the variable, project and --backend echo", async () => {
    const { dir, file } = saFile("billed-project-a");
    const stderr = captureStderr();
    try {
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: dir, OMEGA_VERTEX_SA: file } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      expect(resolved.model).toBe("gemini-3.5-flash");
      const text = stderr.text();
      expect(text.trim().split("\n")).toHaveLength(1);
      expect(text).toContain("Vertex AI");
      expect(text).toContain("OMEGA_VERTEX_SA");
      expect(text).toContain('"billed-project-a"');
      expect(text).toContain("--backend echo");
      expect(text).not.toContain(file); // names the variable, not the path/value
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an ambient GOOGLE_APPLICATION_CREDENTIALS takes the same route and the notice names THAT variable", async () => {
    const { dir, file } = saFile("billed-project-b");
    const stderr = captureStderr();
    try {
      const resolved = await resolveChatBackend(
        { env: { OMEGA_HOME: dir, GOOGLE_APPLICATION_CREDENTIALS: file } as NodeJS.ProcessEnv },
        []
      );
      expect(resolved.ok).toBe(true);
      expect(stderr.text()).toContain("GOOGLE_APPLICATION_CREDENTIALS");
      expect(stderr.text()).not.toContain("OMEGA_VERTEX_SA");
      expect(stderr.text()).toContain('"billed-project-b"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names GOOGLE_CLOUD_PROJECT's project when it overrides the key's project_id (the one actually billed)", async () => {
    const { dir, file } = saFile("key-project");
    const stderr = captureStderr();
    try {
      await resolveChatBackend(
        { env: { OMEGA_HOME: dir, OMEGA_VERTEX_SA: file, GOOGLE_CLOUD_PROJECT: "override-project" } as NodeJS.ProcessEnv },
        []
      );
      expect(stderr.text()).toContain('"override-project"');
      expect(stderr.text()).not.toContain("key-project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an inline-JSON credential is never echoed into the notice", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-house-inline-"));
    const stderr = captureStderr();
    try {
      const inline = JSON.stringify({
        client_email: "omega-vertex@inline-project.iam.gserviceaccount.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nSECRETPEMBODY\n-----END PRIVATE KEY-----\n",
        project_id: "inline-project"
      });
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: dir, OMEGA_VERTEX_SA: inline } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(true);
      expect(stderr.text()).toContain('"inline-project"');
      expect(stderr.text()).not.toContain("SECRETPEMBODY");
      expect(stderr.text()).not.toContain("PRIVATE KEY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no notice when the backend is explicit (--backend vertex is the operator's own choice)", async () => {
    const { dir, file } = saFile("explicit-project");
    const stderr = captureStderr();
    try {
      const resolved = await resolveChatBackend(
        { env: { OMEGA_HOME: dir, OMEGA_VERTEX_SA: file } as NodeJS.ProcessEnv },
        ["--backend", "vertex"]
      );
      expect(resolved.ok).toBe(true);
      expect(stderr.text()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no notice when no Vertex credential variable is set", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-house-none-"));
    const stderr = captureStderr();
    try {
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: dir } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(true);
      expect(stderr.text()).not.toMatch(/Vertex/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("F-034: --backend gateway fails closed without OMEGA_MODEL_BASE_URL", () => {
  // Measured: `env -u OMEGA_MODEL_BASE_URL omega chat --backend gateway` built a provider for the
  // placeholder https://models.example/v1, then retried three "transient" fetch failures per turn with
  // no hint. models-and-providers.md promises a backend fails closed rather than silently falling back.
  function recordingFetch(): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const impl = (async (url: string | URL) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;
    // Marked as a test's stand-in: a provider built with no `fetch` calls no other replaced global fetch.
    return { fetch: markTestFetch(impl), urls };
  }

  it("env unset → a failed resolution naming OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY); nothing is contacted", async () => {
    const recorder = recordingFetch();
    vi.stubGlobal("fetch", recorder.fetch);
    try {
      const resolved = await resolveChatBackend({ env: {} as NodeJS.ProcessEnv, fetch: recorder.fetch }, ["--backend", "gateway"]);
      expect(resolved.ok).toBe(false);
      if (resolved.ok) throw new Error("unreachable");
      expect(resolved.message).toContain("OMEGA_MODEL_BASE_URL");
      expect(resolved.message).toContain("OMEGA_MODEL");
      expect(resolved.message).toContain("OMEGA_MODEL_API_KEY");
      expect(resolved.message).not.toContain("models.example");
      expect(recorder.urls).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a whitespace-only OMEGA_MODEL_BASE_URL is treated as unset", async () => {
    const resolved = await resolveChatBackend({ env: { OMEGA_MODEL_BASE_URL: "   " } as NodeJS.ProcessEnv }, ["--backend", "gateway"]);
    expect(resolved.ok).toBe(false);
  });

  it("the implicit live gateway (OMEGA_CHAT_LIVE, no --backend) fails closed the same way", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-gateway-live-"));
    try {
      const resolved = await resolveChatBackend({ env: { OMEGA_HOME: home, OMEGA_CHAT_LIVE: "1" } as NodeJS.ProcessEnv }, []);
      expect(resolved.ok).toBe(false);
      if (resolved.ok) throw new Error("unreachable");
      expect(resolved.message).toContain("OMEGA_MODEL_BASE_URL");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("env set → resolves, and the provider talks to THAT base URL (from the env chat was given)", async () => {
    const recorder = recordingFetch();
    vi.stubGlobal("fetch", recorder.fetch);
    try {
      const resolved = await resolveChatBackend({
        env: {
          OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1",
          OMEGA_MODEL: "my-model",
          OMEGA_MODEL_API_KEY: "sk-gateway-test"
        } as NodeJS.ProcessEnv
      }, ["--backend", "gateway"]);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      await resolved.provider.generate(request);
      expect(recorder.urls.length).toBeGreaterThan(0);
      expect(recorder.urls.every((url) => url.startsWith("http://127.0.0.1:9/v1"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("chat stream timeout propagation", () => {
  it("applies config overrides to an explicit one-key model selection", async () => {
    const oldFirstByte = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    const oldStreamIdle = process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
    process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = "100";
    process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = "100";
    let calls = 0;
    const fetchImpl = markTestFetch((async () => {
      calls += 1;
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }) as typeof fetch);
    try {
      const resolved = await resolveChatBackend({
        env: {
          OMEGA_HOME: EMPTY_OMEGA_HOME,
          AGENTCC_API_KEY: "sk-agentcc-test-fixture-12345678",
          AGENTCC_BASE_URL: "http://127.0.0.1:9/v1",
          OMEGA_MODEL_RETRY: "off"
        },
        fetch: fetchImpl
      }, ["--model", "futureagi:openai/gpt-4o-mini"], {
        config: { firstByteTimeoutMs: 20, streamIdleTimeoutMs: 0 }
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      let error: unknown;
      try {
        for await (const _event of resolved.provider.stream!(request)) {
          // The endpoint intentionally never yields a body byte.
        }
      } catch (caught) {
        error = caught;
      }
      expect(calls).toBe(1);
      const cause = (error as { cause?: unknown }).cause as { code?: unknown; message?: unknown } | undefined;
      expect(cause).toMatchObject({ code: "MODEL_STREAM_STALLED" });
      expect(cause?.message).toContain("0.02 s");
    } finally {
      if (oldFirstByte === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = oldFirstByte;
      if (oldStreamIdle === undefined) delete process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = oldStreamIdle;
    }
  });

  it("applies config overrides to automatic vendor selection", async () => {
    const oldFirstByte = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    const oldStreamIdle = process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
    process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = "100";
    process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = "100";
    let calls = 0;
    const fetchImpl = markTestFetch((async () => {
      calls += 1;
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }) as typeof fetch);
    vi.stubGlobal("fetch", fetchImpl);
    try {
      const resolved = await resolveChatBackend({
        env: {
          OMEGA_HOME: EMPTY_OMEGA_HOME,
          OPENAI_API_KEY: "sk-test-not-real-0000000000000000",
          OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
          OMEGA_MODEL_RETRY: "off"
        }
      }, ["--model", "auto"], {
        config: { firstByteTimeoutMs: 20, streamIdleTimeoutMs: 0 }
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      let error: unknown;
      try {
        for await (const _event of resolved.provider.stream!(request)) {
          // The endpoint intentionally never yields a body byte.
        }
      } catch (caught) {
        error = caught;
      }
      expect(calls).toBe(1);
      expect(String(error)).toContain("0.02 s");
    } finally {
      vi.unstubAllGlobals();
      if (oldFirstByte === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = oldFirstByte;
      if (oldStreamIdle === undefined) delete process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = oldStreamIdle;
    }
  });

  it("applies config overrides to an explicit Anthropic model selection", async () => {
    const oldFirstByte = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
    const oldStreamIdle = process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
    process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = "100";
    process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = "100";
    let calls = 0;
    const fetchImpl = markTestFetch((async () => {
      calls += 1;
      return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    }) as typeof fetch);
    try {
      const resolved = await resolveChatBackend({
        env: {
          OMEGA_HOME: EMPTY_OMEGA_HOME,
          ANTHROPIC_API_KEY: "sk-ant-test",
          ANTHROPIC_BASE_URL: "http://127.0.0.1:9/v1",
          OMEGA_MODEL_RETRY: "off"
        },
        fetch: fetchImpl
      }, ["--model", "anthropic/claude-sonnet-4-5"], {
        config: { firstByteTimeoutMs: 20, streamIdleTimeoutMs: 0 }
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.message);
      let error: unknown;
      try {
        for await (const _event of resolved.provider.stream!(request)) {
          // The endpoint intentionally never yields a body byte.
        }
      } catch (caught) {
        error = caught;
      }
      expect(calls).toBe(1);
      expect(String(error)).toContain("0.02 s");
    } finally {
      if (oldFirstByte === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = oldFirstByte;
      if (oldStreamIdle === undefined) delete process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS;
      else process.env.OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS = oldStreamIdle;
    }
  });
});

describe("--backend claude-code", () => {
  it.skipIf(process.platform === "win32")(
    "resolves --backend claude-code (and alias claude-sub) and streams through a local claude CLI executable",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-code-dispatch-"));
      const binPath = path.join(dir, "claude");
      const script = [
        "#!/usr/bin/env node",
        'if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDECODE) { process.stderr.write("leaked env"); process.exit(2); }',
      'let input = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { input += c; });',
      'process.stdin.on("end", () => {',
      '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "e2e-sess-1" }) + "\\n");',
      '  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Reply: " + input.trim() } } }) + "\\n");',
      '  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Reply: " + input.trim(), session_id: "e2e-sess-1", usage: { input_tokens: 12, output_tokens: 4 } }) + "\\n");',
      '});'
    ].join("\n");
    writeFileSync(binPath, script, "utf8");
    chmodSync(binPath, 0o755);
    try {
      const env = {
        OMEGA_HOME: dir,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        ANTHROPIC_API_KEY: "test-anthropic-key-stripped",
        CLAUDECODE: "1"
      } as NodeJS.ProcessEnv;
      const resolved = await resolveChatBackend({ env, workspace: dir }, ["--backend", "claude-sub"]);
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      expect(resolved.model).toBe("claude-opus-5-5");
      expect(resolved.provider.id).toBe("claude-code:claude-opus-5-5");

      const reply = await resolved.provider.generate({
        agent: { id: "a", name: "a", instructions: "Be helpful.", model: resolved.model!, sandbox: { mode: "none" } },
        messages: [{ role: "user", content: "ping" }],
        tools: [],
        modalities: ["text"]
      });
      expect(reply.content).toBe("Reply: ping");
      expect(reply.usage).toEqual({ inputTokens: 12, outputTokens: 4, totalTokens: 16 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails cleanly when claude is not on PATH", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-code-missing-"));
    try {
      const resolved = await resolveChatBackend(
        { env: { OMEGA_HOME: dir, PATH: dir } as NodeJS.ProcessEnv },
        ["--backend", "claude-code"]
      );
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.message).toMatch(/Claude Code \(`claude`\) was not found/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
