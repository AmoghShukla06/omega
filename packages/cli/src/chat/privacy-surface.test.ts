import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrivacySlashCommand, runPrivacyCommand } from "./privacy-surface.js";
import { loadLocalDiagnostics } from "./local-diagnostics.js";
import { resolveChatProcessingLocation } from "./processing-location.js";
import { createDefaultChatOperatorState } from "./operator-state.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

describe("privacy surface", () => {
  let workspaceRoot: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  const now = (): Date => new Date("2026-07-05T00:00:00.000Z");

  beforeEach(() => {
    workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-priv-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-priv-home-"));
    env = { OMEGA_HOME: home };
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("states the actual network posture plainly with diagnostics OFF by default", () => {
    const out = capture();
    const command = createPrivacySlashCommand<unknown>({ io: { stdout: out.stdout }, json: false, workspaceRoot, env, now });
    void command.run("/privacy", {});
    const text = out.text();
    expect(text).toContain("local data stays on this machine");
    expect(text).toContain("anonymous analytics may be on");
    expect(text).not.toContain("everything stays on this machine");
    // Product telemetry is on by default, with the controls that turn it off.
    expect(text).toContain("are ON by default");
    expect(text).toContain("omega telemetry off");
    expect(text).toContain("never uploaded");
    expect(text).toContain("Local diagnostics: OFF");
    expect(text).toContain(".omega/local-diagnostics.json");
    expect(text).toContain("/feedback export");
  });

  it("enables a truthful local-only mode across the privacy surface", () => {
    const localEnv = { ...env, OMEGA_LOCAL_ONLY: "1", FI_API_KEY: "key", FI_SECRET_KEY: "secret" };
    const text = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env: localEnv, now }, "/privacy");
    expect(text).toContain("local-only: ON");
    expect(text).toContain("analytics, scrubbed crash reporting, update checks");
    expect(text).toContain("Remote tools: OFF");
    expect(text).not.toContain("Future AGI tracing");
    const json = JSON.parse(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env: localEnv, now }, "/privacy --json").trim()) as {
      privacy: { localOnly: boolean; telemetry: boolean; remoteTools: boolean; phoneHome: boolean; networkChecks: Array<{ disabled: boolean }> };
    };
    expect(json.privacy.localOnly).toBe(true);
    expect(json.privacy.telemetry).toBe(false);
    expect(json.privacy.remoteTools).toBe(false);
    expect(json.privacy.phoneHome).toBe(false);
    expect(json.privacy.networkChecks.every((check) => check.disabled)).toBe(true);
  });

  it("says traces go to Future AGI when both FI keys are set, with content opt-in by default and opt-out when enabled (TRACE-FI)", () => {
    const fiEnv = { ...env, FI_API_KEY: "fi-key-1234", FI_SECRET_KEY: "fi-secret-5678", FI_BASE_URL: "https://fi.example.test" };
    const text = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env: fiEnv, now }, "/privacy");
    expect(text).not.toContain("everything stays on this machine");
    expect(text).toContain("Future AGI tracing");
    expect(text).toContain("https://fi.example.test/tracer/v1/traces");
    expect(text).toContain("OMEGA_FI_TRACING=off");
    expect(text).toContain("OMEGA_FI_CAPTURE_CONTENT=true");
    expect(text).not.toContain("fi-secret-5678");
    const json = JSON.parse(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env: fiEnv, now }, "/privacy --json").trim()) as {
      privacy: { traceExport?: Array<{ what: string; contacts: string; sendsUserData: boolean }> };
    };
    expect(json.privacy.traceExport).toEqual([
      expect.objectContaining({ what: "futureAgiTracing", contacts: "https://fi.example.test/tracer/v1/traces", sendsUserData: false })
    ]);

    const optInEnv = { ...fiEnv, OMEGA_FI_CAPTURE_CONTENT: "true" };
    const optInText = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env: optInEnv, now }, "/privacy");
    expect(optInText).toContain("OMEGA_FI_CAPTURE_CONTENT=false");
    const optInJson = JSON.parse(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env: optInEnv, now }, "/privacy --json").trim()) as {
      privacy: { traceExport?: Array<{ what: string; contacts: string; sendsUserData: boolean }> };
    };
    expect(optInJson.privacy.traceExport).toEqual([
      expect.objectContaining({ what: "futureAgiTracing", contacts: "https://fi.example.test/tracer/v1/traces", sendsUserData: true })
    ]);
  });

  it("runs in a test process without the developer's Future AGI keys (vitest.setup.ts)", () => {
    // Otherwise every runtime a CLI test builds would trace to the real platform.
    expect(process.env.FI_API_KEY).toBeUndefined();
    expect(process.env.FI_SECRET_KEY).toBeUndefined();
  });

  it("lists no trace export when the FI keys are absent", () => {
    const json = JSON.parse(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env, now }, "/privacy --json").trim()) as {
      privacy: { traceExport?: unknown };
    };
    expect(json.privacy.traceExport).toBeUndefined();
  });

  it("toggles the opt-in ledger on and persists consent", () => {
    const out = capture();
    const command = createPrivacySlashCommand<unknown>({ io: { stdout: out.stdout }, json: false, workspaceRoot, env, now });
    void command.run("/privacy diagnostics on", {});
    expect(out.text()).toContain("Local diagnostics: ON");
    expect(loadLocalDiagnostics(workspaceRoot, env).enabled).toBe(true);

    void command.run("/privacy diagnostics off", {});
    expect(out.text()).toContain("Local diagnostics: OFF");
    expect(loadLocalDiagnostics(workspaceRoot, env).enabled).toBe(false);
  });

  it("repeats the active model processing location in text and JSON", () => {
    const location = resolveChatProcessingLocation({ backend: "vertex", provider: "vertex", env: { ...env, GOOGLE_CLOUD_LOCATION: "europe-west4" } });
    const input = { io: { stdout: { write: () => true } }, json: false, workspaceRoot, env, now, getProcessingLocation: () => location };
    expect(runPrivacyCommand(input, "/privacy")).toContain("Current model processing location: europe-west4");
    const parsed = JSON.parse(runPrivacyCommand({ ...input, json: true }, "/privacy --json")) as { privacy: { processingLocation: { label: string } } };
    expect(parsed.privacy.processingLocation.label).toBe("europe-west4");
  });

  it("turns session PII masking on and reports it in the posture", () => {
    const state = createDefaultChatOperatorState();
    const command = createPrivacySlashCommand<unknown>({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env, now, state });
    expect(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env, now, state }, "/privacy")).toContain("PII prompt masking: OFF");
    expect(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env, now, state }, "/privacy mask on")).toContain("PII prompt masking: ON");
    expect(state.piiMasking).toBe(true);
    void command.run("/privacy mask off", {});
    expect(state.piiMasking).toBe(false);

    const json = JSON.parse(runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env, now, state }, "/privacy mask on --json").trim()) as {
      privacy: { maskToggled: boolean; piiMasking: { enabled: boolean; strategy: string; boundaries: string[] } };
    };
    expect(json.privacy.maskToggled).toBe(true);
    expect(json.privacy.piiMasking).toEqual({
      enabled: true,
      strategy: "mask",
      boundaries: ["input", "toolArguments", "toolResult", "output"]
    });
  });

  it("emits an honest JSON posture that says nothing leaves the machine", () => {
    const json = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env, now }, "/privacy --json");
    const parsed = JSON.parse(json.trim()) as {
      privacy: {
        phoneHome: boolean;
        uploaded: boolean;
        diagnostics: { enabled: boolean };
        stored: Array<{ uploaded: boolean }>;
      };
    };
    expect(parsed.privacy.phoneHome).toBe(false);
    expect(parsed.privacy.uploaded).toBe(false);
    expect(parsed.privacy.diagnostics.enabled).toBe(false);
    expect(parsed.privacy.stored.every((entry) => entry.uploaded === false)).toBe(true);
  });

  it("reflects the toggled state in JSON after enabling", () => {
    const json = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: true, workspaceRoot, env, now }, "/privacy diagnostics on --json");
    const parsed = JSON.parse(json.trim()) as { privacy: { toggled: string; diagnostics: { enabled: boolean } } };
    expect(parsed.privacy.toggled).toBe("on");
    expect(parsed.privacy.diagnostics.enabled).toBe(true);
    expect(loadLocalDiagnostics(workspaceRoot, env).enabled).toBe(true);
  });

  it("lists model, remote MCP, web search, and web fetch destinations without credential values", () => {
    const configuredEnv = {
      ...env,
      ANTHROPIC_BASE_URL: "https://proxy.example.test/v1",
      OMEGA_WEB_FETCH_ALLOWED_DOMAINS: "docs.example.test, *.trusted.example.test",
      OMEGA_SEARCH_PROVIDER: "brave",
      OMEGA_BRAVE_API_KEY: "brave-secret"
    };
    const input = {
      io: { stdout: { write: () => true } },
      json: false,
      workspaceRoot,
      env: configuredEnv,
      now,
      getActiveRoute: () => ({ backend: "anthropic", provider: "anthropic" }),
      getMcpServers: () => [{
        name: "remote-tools",
        url: "https://mcp.example.test/mcp",
        authTokenEnv: "MCP_TOKEN",
        headers: { "X-Workspace": "sensitive-value" },
        trusted: false
      }, { name: "local-tools", command: "local-mcp" }],
      getEgressHosts: () => ["docs.example.test", "docs.example.test"]
    };
    const text = runPrivacyCommand(input, "/privacy");
    expect(text).toContain("anthropic [model]  contacts: proxy.example.test");
    expect(text).toContain("remote-tools [mcp]  contacts: mcp.example.test");
    expect(text).toContain("sends: tool arguments and returned tool data");
    expect(text).toContain("credential names: MCP_TOKEN, header:X-Workspace");
    expect(text).toContain("brave [web_search]  contacts: api.search.brave.com");
    expect(text).toContain("web_fetch [web_fetch]  contacts: docs.example.test");
    expect(text).toContain("allowlisted domains: docs.example.test, *.trusted.example.test");
    expect(text).not.toContain("brave-secret");
    expect(text).not.toContain("sensitive-value");
    expect(text).not.toContain("local-tools [mcp]");

    const parsed = JSON.parse(runPrivacyCommand({ ...input, json: true }, "/privacy --json").trim()) as {
      privacy: { destinations: Array<{ kind: string; name: string; contacts: string; credentials?: string[] }> };
    };
    expect(parsed.privacy.destinations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "model", name: "anthropic", contacts: "proxy.example.test" }),
      expect.objectContaining({ kind: "mcp", name: "remote-tools", contacts: "mcp.example.test", credentials: ["MCP_TOKEN", "header:X-Workspace"] }),
      expect.objectContaining({ kind: "web_search", name: "brave", contacts: "api.search.brave.com" }),
      expect.objectContaining({ kind: "web_fetch", name: "web_fetch", contacts: "docs.example.test" })
    ]));
  });

  it("uses safe defaults when no live route, MCP, or fetch history is supplied", () => {
    const text = runPrivacyCommand({ io: { stdout: { write: () => true } }, json: false, workspaceRoot, env, now }, "/privacy");
    expect(text).toContain("configured provider [model]");
    expect(text).toContain("duckduckgo [web_search]  contacts: api.duckduckgo.com");
    expect(text).toContain("any HTTPS host supplied to web_fetch (no host contacted yet)");
  });
});
