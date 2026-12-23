import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authCommand } from "../../auth-command.js";
import { decorateTurnError } from "../auth-error-hint.js";
import {
  inferActiveManagedLoginMethod,
  setManagedSettingsSystemPathForTests,
} from "../managed-settings.js";
import { repairProjectChatBackendOnLogout } from "../config.js";
import { CONNECT_VENDORS, VENDOR_PROFILES, resolveConnectBackend } from "../../connect/backend.js";
import {
  currentHeldSecretValues,
  knownSecretValues,
  registerHeldSecretValues,
  stringifyRedacted,
} from "../../connect/known-secret-values.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { getProviderCredential, saveProviderCredential } from "../../auth/keyring.js";
import { clearGatewayAuth, loadGatewayAuth, saveGatewayAuth } from "../../gateway-auth-store.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTuiProviderRebind } from "./provider-rebind.js";
import {
  createStreamTerminalSanitizer,
  isSafeForLiveTerminalMasking,
  safeTuiHandlers,
  safeTuiText,
} from "./error-safety.js";
import {
  checkLiveCredentialBeforeTurn,
  resolveLiveCredentialSnapshot,
} from "./live-credential-guard.js";
import { resolveTuiSlash, TUI_NATIVE_COMMANDS } from "./slash.js";
import { SLASH_ENTER_GUARDED } from "./slash-menu-enter.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeInitialStatus(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    vendor: "openai",
    model: "gpt-4o",
    providerId: "gpt-4o",
    sandbox: false,
    turn: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: true,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    ...overrides,
  };
}

function createStubController(
  invalidateCredentials: ChatTuiController["invalidateCredentials"],
  onHandlers?: (handlers: TuiEventHandlers) => void,
): ChatTuiController {
  let handlers: TuiEventHandlers | undefined;
  return {
    start: async (h) => {
      handlers = h;
      onHandlers?.(h);
      h.onStatus({
        vendor: "openai",
        model: "gpt-4o",
        providerId: "gpt-4o",
        busy: false,
        statusLabel: "ready",
        sessionReady: true,
      });
    },
    submit: () => {},
    interrupt: () => {},
    resolveApproval: () => {},
    selectModel: () => {},
    switchModel: async () => ({
      ok: true,
      vendor: "openai",
      model: "gpt-4o",
      providerId: "gpt-4o",
      liveRebound: true,
    }),
    ...(invalidateCredentials !== undefined ? { invalidateCredentials } : {}),
    stop: () => {
      handlers?.onExit();
    },
  };
}

async function flushAsync(ms = 60): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("live session credential invalidation, redaction, and logout hardening", () => {
  it("collects provider-store secrets into knownSecretValues and masks them in persisted and live output", async () => {
    const omegaHome = makeTempDir("omega-pr-c-secrets-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const providerStore = new OmegaProviderStore({ env });
    const unusualKey = "plain-cohere-token-without-prefix-994411";

    await providerStore.addAccount({
      providerId: "cohere",
      label: "work",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(unusualKey) },
    });

    const known = await knownSecretValues(env);
    expect(known).toContain(unusualKey);
    expect(currentHeldSecretValues()).toContain(unusualKey);

    const persisted = stringifyRedacted({ reply: `Used ${unusualKey} for call` }, known);
    expect(persisted).not.toContain(unusualKey);

    expect(safeTuiText(`Echoing ${unusualKey} live`)).not.toContain(unusualKey);

    // Chunked streaming must also mask the secret when split across delta boundaries.
    const sanitizer = createStreamTerminalSanitizer();
    const part1 = sanitizer.push("Key is plain-cohere-token-");
    const part2 = sanitizer.push("without-prefix-994411 ok.");
    const tail = sanitizer.flush();
    const combined = `${part1}${part2}${tail}`;
    expect(combined).not.toContain(unusualKey);
    expect(combined).toContain("[redacted-key]");
    expect(combined).toContain("ok.");

    // Pasted key registered mid-session stays masked in live output even before disk reload.
    const pastedKey = "pasted-live-token-xyz987654";
    registerHeldSecretValues([pastedKey]);
    expect(safeTuiText(`Live reply: ${pastedKey}`)).not.toContain(pastedKey);

    // Ordinary words from unrelated env vars (e.g. POSTGRES_PASSWORD=postgres) must never corrupt
    // live replies or approval commands.
    await knownSecretValues({ OMEGA_HOME: omegaHome, POSTGRES_PASSWORD: "postgres" });
    expect(isSafeForLiveTerminalMasking("postgres")).toBe(false);
    expect(safeTuiText("Start the postgres container")).toBe("Start the postgres container");
    const observedApprovals: string[] = [];
    const observedEvents: string[] = [];
    const wrapped = safeTuiHandlers({
      onMessage: () => {},
      onStreamDelta: (t) => observedEvents.push(`delta:${t}`),
      onStreamEnd: () => observedEvents.push("end"),
      onTool: (tool) => observedEvents.push(`tool:${tool.name}`),
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => observedApprovals.push(req.command),
      onModelOptions: () => {},
      onExit: () => {},
    });
    wrapped.onApproval({
      id: "appr-pg",
      command: "psql -U postgres",
      risk: "medium",
    });
    expect(observedApprovals).toEqual(["psql -U postgres"]);

    // Trailing non-secret text held back for prefix checking must flush BEFORE the next tool row.
    registerHeldSecretValues(["secret-prefix-token-123456"]);
    wrapped.onStreamDelta("Reading the project files");
    wrapped.onTool({ id: "t-1", name: "read_file", state: "running" });
    wrapped.onStreamEnd();
    const toolIndex = observedEvents.indexOf("tool:read_file");
    expect(toolIndex).toBeGreaterThan(0);
    const textBeforeTool = observedEvents
      .slice(0, toolIndex)
      .filter((e) => e.startsWith("delta:"))
      .map((e) => e.slice("delta:".length))
      .join("");
    expect(textBeforeTool).toBe("Reading the project files");
  });

  it("matches resolveConnectBackend presence and source precedence across all built-in vendors (including keyless local and key files)", async () => {
    const emptyHome = makeTempDir("omega-pr-c-parity-empty-");
    const emptyEnv: NodeJS.ProcessEnv = { OMEGA_HOME: emptyHome };
    for (const vendor of CONNECT_VENDORS) {
      if (vendor === "vertex") continue;
      const snap = await resolveLiveCredentialSnapshot(vendor, emptyEnv);
      const resolved = await resolveConnectBackend({ vendor, env: emptyEnv });
      expect(snap.present, `empty presence mismatch for ${vendor}`).toBe(resolved.ok);
      if (VENDOR_PROFILES[vendor]?.keyless === true) {
        expect(snap.present).toBe(true);
        expect(snap.source).toBe("local");
        expect(resolved.ok && resolved.source).toBe("local");
      }
    }

    // Key-file source (`<omega home>/<vendor>.key`) matches resolveConnectBackend across keyed vendors.
    const keyFileHome = makeTempDir("omega-pr-c-parity-keyfile-");
    const keyFileEnv: NodeJS.ProcessEnv = { OMEGA_HOME: keyFileHome };
    const syntheticKey = "groq-file-token-998877665544";
    writeFileSync(path.join(keyFileHome, "groq.key"), `${syntheticKey}\n`, { mode: 0o600 });
    const groqSnap = await resolveLiveCredentialSnapshot("groq", keyFileEnv);
    const groqBackend = await resolveConnectBackend({ vendor: "groq", env: keyFileEnv });
    expect(groqBackend.ok).toBe(true);
    expect(groqSnap.present).toBe(true);
    expect(groqSnap.source).toBe("key-file");
    expect(groqBackend.ok && groqBackend.source).toBe("key-file");

    // Removing the key file triggers removal detection and decorates with a /login fix hint.
    rmSync(path.join(keyFileHome, "groq.key"));
    const afterDelete = await checkLiveCredentialBeforeTurn({
      vendor: "groq",
      previousSnapshot: groqSnap,
      env: keyFileEnv,
    });
    expect(afterDelete.status).toBe("removed");
    if (afterDelete.status === "removed") {
      const decorated = decorateTurnError(afterDelete.reason);
      expect(decorated).toContain("/login");
    }
  });

  it("detects removed and rotated credentials before the next turn", async () => {
    const omegaHome = makeTempDir("omega-pr-c-guard-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const store = new OmegaConnectStore({ env });

    const initialKey = ["sk", "initial", "key", "1111111111111111"].join("-");
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(initialKey),
    });

    const snap1 = await resolveLiveCredentialSnapshot("openai", env);
    expect(snap1.present).toBe(true);
    expect(snap1.fingerprint).not.toContain(initialKey);

    const unchanged = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snap1,
      env,
    });
    expect(unchanged.status).toBe("unchanged");

    const rotatedKey = ["sk", "rotated", "key", "2222222222222222"].join("-");
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(rotatedKey),
    });
    const rotated = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snap1,
      env,
    });
    expect(rotated.status).toBe("changed");

    await store.clearCredential("openai");
    const removed = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: rotated.status === "changed" ? rotated.snapshot : snap1,
      env,
    });
    expect(removed.status).toBe("removed");
  });

  it("clears stale project chat.config.json backend and model pins on logout", () => {
    const workspace = makeTempDir("omega-pr-c-proj-");
    const omegaDir = path.join(workspace, ".omega");
    mkdirSync(omegaDir, { recursive: true });
    const projectConfigFile = path.join(omegaDir, "chat.config.json");
    writeFileSync(
      projectConfigFile,
      JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-5", verbose: true }, null, 2),
    );

    expect(repairProjectChatBackendOnLogout(workspace, "openai")).toBe(false);
    expect(repairProjectChatBackendOnLogout(workspace, "anthropic")).toBe(true);

    const after = JSON.parse(readFileSync(projectConfigFile, "utf8")) as Record<string, unknown>;
    expect(after.backend).toBeUndefined();
    expect(after.model).toBeUndefined();
    expect(after.verbose).toBe(true);
  });

  it("routes /signout identically to /logout and guards both in the slash menu", () => {
    expect(resolveTuiSlash("/signout")).toEqual({ kind: "logout" });
    expect(resolveTuiSlash("/signout gpt")).toEqual({ kind: "logout", requested: "gpt" });
    expect(SLASH_ENTER_GUARDED.has("/logout")).toBe(true);
    expect(SLASH_ENTER_GUARDED.has("/signout")).toBe(true);
    const logoutEntry = TUI_NATIVE_COMMANDS.find((entry) => entry.name === "/logout");
    expect(logoutEntry?.aliases).toContain("/signout");
    expect(logoutEntry?.summary.toLowerCase()).toContain("delete");
  });

  it("asks to confirm before deleting stored credentials and cancels on bare Enter", async () => {
    const omegaHome = makeTempDir("omega-pr-c-confirm-");
    const workspace = makeTempDir("omega-pr-c-confirm-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const connectStore = new OmegaConnectStore({ env });
    const confirmKey = ["sk", "confirm", "guard", "1234567890abcdef"].join("-");
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(confirmKey),
    });

    const invalidate = vi.fn(async () => ({
      invalidatedActive: true,
      note: "active session credentials cleared — use /login or /model to connect a provider.",
    }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: makeInitialStatus(),
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout" }],
      }),
    );

    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toContain("Confirm sign-out");
      },
      { timeout: 5_000 },
    );
    // Credential is still on disk before confirmation.
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();

    // Bare Enter cancels instead of deleting the key.
    inst.stdin.write("\r");
    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toContain("Sign-out cancelled");
      },
      { timeout: 5_000 },
    );
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    inst.unmount();
  });

  it("ignores y on a pending sign-out confirmation while an approval card covers the screen", async () => {
    const omegaHome = makeTempDir("omega-pr-c-appr-cover-");
    const workspace = makeTempDir("omega-pr-c-appr-cover-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const connectStore = new OmegaConnectStore({ env });
    const guardKey = ["sk", "approval", "cover", "1234567890abcdef"].join("-");
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(guardKey),
    });

    let liveHandlers: TuiEventHandlers | undefined;
    const invalidate = vi.fn(async () => ({ invalidatedActive: true }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate, (h) => {
          liveHandlers = h;
        }),
        initialStatus: makeInitialStatus(),
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout" }],
      }),
    );

    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toContain("Confirm sign-out");
      },
      { timeout: 5_000 },
    );

    // An approval card takes over the screen; typing 'y' must NOT delete the stored key.
    liveHandlers?.onApproval({
      id: "appr-cover-1",
      command: "echo hello",
      risk: "low",
    });
    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toContain("echo hello");
      },
      { timeout: 5_000 },
    );

    inst.stdin.write("y");
    await flushAsync(80);
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    inst.unmount();
  });

  it("resolves vendor aliases on /logout, clears project config, and invalidates live credentials on confirmation", async () => {
    const omegaHome = makeTempDir("omega-pr-c-alias-");
    const workspace = makeTempDir("omega-pr-c-alias-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const connectStore = new OmegaConnectStore({ env });
    const aliasKey = ["sk", "alias", "logout", "1234567890abcdef"].join("-");
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(aliasKey),
    });
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    const projCfg = path.join(workspace, ".omega", "chat.config.json");
    writeFileSync(projCfg, JSON.stringify({ backend: "openai", model: "gpt-4o" }));

    const invalidate = vi.fn(async () => ({
      invalidatedActive: true,
      note: "active session credentials cleared — use /login or /model to connect a provider.",
    }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: makeInitialStatus(),
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout gpt" }],
      }),
    );

    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toContain("openai credential");
      },
      { timeout: 5_000 },
    );
    inst.stdin.write("y");
    await vi.waitFor(
      async () => {
        expect((await connectStore.load()).credentials.openai).toBeUndefined();
        expect(invalidate).toHaveBeenCalledWith(["openai"]);
      },
      { timeout: 5_000 },
    );

    const updatedProj = JSON.parse(readFileSync(projCfg, "utf8")) as Record<string, unknown>;
    expect(updatedProj.backend).toBeUndefined();
    expect(existsSync(projCfg)).toBe(true);
    inst.unmount();
  });

  it("removes providers.json and custom provider accounts on /logout all --yes even when connect.json is empty", async () => {
    const omegaHome = makeTempDir("omega-pr-c-all-");
    const workspace = makeTempDir("omega-pr-c-all-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const providerStore = new OmegaProviderStore({ env });
    await providerStore.addAccount({
      providerId: "acme-custom",
      label: "custom-key",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("custom-provider-key-99887766") },
    });

    const invalidate = vi.fn(async () => ({ invalidatedActive: true }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: makeInitialStatus({
          vendor: "acme-custom",
          model: "acme-1",
          providerId: "acme-1",
        }),
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout all --yes" }],
      }),
    );

    await vi.waitFor(
      async () => {
        const remaining = (await providerStore.list()).accounts.filter(
          (a) => a.provenance !== "connect-v1",
        );
        expect(remaining).toHaveLength(0);
        expect(invalidate).toHaveBeenCalled();
      },
      { timeout: 5_000 },
    );
    expect(inst.lastFrame()).not.toContain("Not logged in to any stored provider");
    inst.unmount();
  });

  it("accepts AGENTCC_API_KEY one-key gateway credentials on gateway, openai, and anthropic routes", async () => {
    const omegaHome = makeTempDir("omega-pr-c-onekey-");
    const oneKey = ["sk", "agentcc", "test", "onekey", "99887766"].join("-");
    const env: NodeJS.ProcessEnv = {
      OMEGA_HOME: omegaHome,
      AGENTCC_API_KEY: oneKey,
      AGENTCC_BASE_URL: "http://127.0.0.1:49999/v1",
    };

    for (const vendor of ["gateway", "openai", "anthropic"] as const) {
      const snap = await resolveLiveCredentialSnapshot(vendor, env);
      expect(snap.present, `expected one-key snapshot present for ${vendor}`).toBe(true);
      expect(snap.source).toBe("gateway");
      const check = await checkLiveCredentialBeforeTurn({
        vendor,
        previousSnapshot: snap,
        env,
      });
      expect(check.status).toBe("unchanged");
    }

    const gwRebind = await resolveTuiProviderRebind({
      vendor: "gateway",
      model: "openai/gpt-5-mini",
      env,
    });
    expect(gwRebind.ok).toBe(true);

    // Real controller turn, sign-out refusal, and re-auth on `--backend gateway` and `--backend openai` with AGENTCC_API_KEY only.
    const readAuthHeader = (input: RequestInfo | URL, init?: RequestInit): string => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      return headers.get("authorization") ?? "";
    };
    const makeStubFetch = (hits: Array<{ url: string; auth: string }>, replyText: () => string) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const auth = readAuthHeader(input, init);
        hits.push({ url, auth });
        if (url.endsWith("/models") || url.includes("/models?")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [
                { id: "openai/gpt-5-mini" },
                { id: "openai/gpt-5.4" },
                { id: "anthropic/claude-sonnet-4-6" },
                { id: "mistral/mistral-large-latest" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const text = replyText();
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { stream?: boolean }) : {};
        if (url.includes("/responses")) {
          if (parsed.stream === true) {
            const sse =
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n` +
              `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(
            JSON.stringify({
              id: "resp-1",
              status: "completed",
              output: [
                { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
              ],
              output_text: text,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.stream === true) {
          const sse = `data: ${JSON.stringify({ id: "cmpl-1", model: "openai/gpt-5-mini", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "cmpl-1",
            model: "openai/gpt-5-mini",
            choices: [
              { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

    const rotatedOneKey = ["sk", "agentcc", "test", "rotated", "11223344"].join("-");
    for (const [backend, model] of [
      ["gateway", "openai/gpt-5-mini"],
      ["openai", "gpt-5-mini"],
    ] as const) {
      const workspace = makeTempDir(`omega-pr-c-onekey-ws-${backend}-`);
      const sessionEnv: NodeJS.ProcessEnv = {
        ...env,
        OMEGA_MODELS_DEV_REFRESH: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
      };
      const hits: Array<{ url: string; auth: string }> = [];
      const errors: string[] = [];
      const deltas: string[] = [];
      const messages: string[] = [];
      let currentReply = "one-key-turn-1";
      const controller = createLiveTuiController({
        args: ["--no-society-auto", "--backend", backend, "--model", model],
        workspaceRoot: workspace,
        io: {
          env: sessionEnv,
          fetch: makeStubFetch(hits, () => currentReply),
        },
      });
      await controller.start({
        onMessage: (m) => {
          messages.push(m.text);
          if (m.role === "system" && /credential|signed out|removed|TUI-TURN-001/i.test(m.text)) {
            errors.push(m.text);
          }
        },
        onStreamDelta: (t) => {
          deltas.push(t);
        },
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: () => {},
        onModelOptions: () => {},
        onExit: () => {},
      });
      // Turn 1: initial one-key request succeeds.
      controller.submit("ping one-key");
      await vi.waitFor(
        () => expect([...deltas, ...messages].join("\n")).toContain("one-key-turn-1"),
        { timeout: 15_000 },
      );
      expect(errors).toEqual([]);
      const hitsAfterTurn1 = hits.length;
      expect(hitsAfterTurn1).toBeGreaterThanOrEqual(1);
      expect(hits.some((h) => h.auth === `Bearer ${oneKey}`)).toBe(true);

      // Sign out / remove AGENTCC_API_KEY: next turn must be refused before any network call.
      delete sessionEnv.AGENTCC_API_KEY;
      if (backend === "gateway") {
        const inv = await controller.invalidateCredentials?.(["gateway", "future-agi"]);
        expect(inv?.invalidatedActive).toBe(true);
      }
      controller.submit("ping after one-key signout");
      await vi.waitFor(() => expect(errors.length).toBeGreaterThanOrEqual(1), { timeout: 15_000 });
      expect(hits.length).toBe(hitsAfterTurn1);

      // Re-auth with a rotated one-key: live-controller rebinds and uses the new key.
      sessionEnv.AGENTCC_API_KEY = rotatedOneKey;
      currentReply = "one-key-reauth-ok";
      controller.submit("ping after one-key reauth");
      await vi.waitFor(
        () => expect([...deltas, ...messages].join("\n")).toContain("one-key-reauth-ok"),
        { timeout: 15_000 },
      );
      expect(hits.slice(hitsAfterTurn1).some((h) => h.auth === `Bearer ${rotatedOneKey}`)).toBe(
        true,
      );
      expect(hits.slice(hitsAfterTurn1).some((h) => h.auth === `Bearer ${oneKey}`)).toBe(false);
      controller.stop();
    }
  }, 30_000);

  it("invalidates default gateway route (plain omega chat) on /logout gateway, supports re-auth, and refuses canonical --model mistral/... on key removal", async () => {
    const readAuthHeader = (input: RequestInfo | URL, init?: RequestInit): string => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      return headers.get("authorization") ?? "";
    };
    const makeChatFetch = (hits: Array<{ url: string; auth: string }>, replyText: () => string) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const auth = readAuthHeader(input, init);
        hits.push({ url, auth });
        if (url.endsWith("/models") || url.includes("/models?")) {
          return new Response(
            JSON.stringify({
              object: "list",
              data: [{ id: "openai/gpt-5-mini" }, { id: "mistral/mistral-large-latest" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const text = replyText();
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { stream?: boolean }) : {};
        if (url.includes("/responses")) {
          if (parsed.stream === true) {
            const sse =
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n` +
              `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-2", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(
            JSON.stringify({
              id: "resp-2",
              status: "completed",
              output: [
                { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
              ],
              output_text: text,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.stream === true) {
          const sse = `data: ${JSON.stringify({ id: "cmpl-2", model: "test-model", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "cmpl-2",
            model: "test-model",
            choices: [
              { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

    // 1. Plain `omega chat` (no --backend) routed via stored Gateway auth.
    const gwHome = makeTempDir("omega-pr-c-default-gw-");
    const gwWs = makeTempDir("omega-pr-c-default-gw-ws-");
    const gwEnv: NodeJS.ProcessEnv = {
      OMEGA_HOME: gwHome,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const gwToken1 = ["gw", "default", "route", "token", "11223344"].join("-");
    const gwToken2 = ["gw", "default", "reauth", "token", "55667788"].join("-");
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:49998",
        authMode: "device",
        accessToken: gwToken1,
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    const gwHits: Array<{ url: string; auth: string }> = [];
    const gwErrors: string[] = [];
    const gwDeltas: string[] = [];
    const gwMessages: string[] = [];
    let gwReply = "gw-turn-1-ok";
    const gwCtrl = createLiveTuiController({
      args: ["--no-society-auto"],
      workspaceRoot: gwWs,
      io: { env: gwEnv, fetch: makeChatFetch(gwHits, () => gwReply) },
    });
    await gwCtrl.start({
      onMessage: (m) => {
        gwMessages.push(m.text);
        if (m.role === "system" && /credential|signed out|removed|TUI-TURN-001/i.test(m.text)) {
          gwErrors.push(m.text);
        }
      },
      onStreamDelta: (t) => {
        gwDeltas.push(t);
      },
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {},
    });
    // Turn 1: succeeds using gwToken1.
    gwCtrl.submit("first message");
    await vi.waitFor(
      () => expect([...gwDeltas, ...gwMessages].join("\n")).toContain("gw-turn-1-ok"),
      { timeout: 15_000 },
    );
    const hitsBeforeLogout = gwHits.length;
    expect(hitsBeforeLogout).toBeGreaterThanOrEqual(1);
    expect(gwHits.some((h) => h.auth === `Bearer ${gwToken1}`)).toBe(true);

    // In-TUI `/logout gateway`: invalidates active route and blocks Turn 2 without sending a request.
    clearGatewayAuth(gwEnv);
    const inv = await gwCtrl.invalidateCredentials?.(["gateway", "future-agi"]);
    expect(inv?.invalidatedActive).toBe(true);

    gwCtrl.submit("second message after logout");
    await vi.waitFor(() => expect(gwErrors.length).toBeGreaterThanOrEqual(1), { timeout: 15_000 });
    expect(gwHits.length).toBe(hitsBeforeLogout);

    // Re-auth with gwToken2: live-controller automatically rebinds and sends gwToken2 (never gwToken1).
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:49998",
        authMode: "device",
        accessToken: gwToken2,
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    gwReply = "gw-reauth-turn-3-ok";
    gwCtrl.submit("third message after reauth");
    await vi.waitFor(
      () => expect([...gwDeltas, ...gwMessages].join("\n")).toContain("gw-reauth-turn-3-ok"),
      { timeout: 15_000 },
    );
    const hitsAfterReauth = gwHits.length;
    expect(hitsAfterReauth).toBeGreaterThan(hitsBeforeLogout);
    expect(gwHits.slice(hitsBeforeLogout).some((h) => h.auth === `Bearer ${gwToken2}`)).toBe(true);
    expect(gwHits.slice(hitsBeforeLogout).some((h) => h.auth === `Bearer ${gwToken1}`)).toBe(false);

    // External sign-out (without calling invalidateCredentials): pre-turn guard still refuses Turn 4.
    const errorsBeforeExternalLogout = gwErrors.length;
    clearGatewayAuth(gwEnv);
    gwCtrl.submit("fourth message after external logout");
    await vi.waitFor(() => expect(gwErrors.length).toBeGreaterThan(errorsBeforeExternalLogout), {
      timeout: 15_000,
    });
    expect(gwHits.length).toBe(hitsAfterReauth);
    gwCtrl.stop();

    // 2. Canonical `--model mistral/...` (no --backend): removing the mistral key refuses the next turn.
    const mistralHome = makeTempDir("omega-pr-c-canon-mistral-");
    const mistralWs = makeTempDir("omega-pr-c-canon-mistral-ws-");
    const mistralEnv: NodeJS.ProcessEnv = {
      OMEGA_HOME: mistralHome,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const provStore = new OmegaProviderStore({ env: mistralEnv });
    const acct = await provStore.addAccount({
      providerId: "mistral",
      label: "Mistral",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(["mistral", "canon", "key", "55667788"].join("-")),
      },
      makeDefault: true,
    });
    const mHits: Array<{ url: string; auth: string }> = [];
    const mErrors: string[] = [];
    const mDeltas: string[] = [];
    const mMessages: string[] = [];
    const mCtrl = createLiveTuiController({
      args: ["--no-society-auto", "--model", "mistral/mistral-large-latest"],
      workspaceRoot: mistralWs,
      io: { env: mistralEnv, fetch: makeChatFetch(mHits, () => "turn-ok") },
    });
    await mCtrl.start({
      onMessage: (m) => {
        mMessages.push(m.text);
        if (m.role === "system" && /credential|signed out|removed|TUI-TURN-001/i.test(m.text)) {
          mErrors.push(m.text);
        }
      },
      onStreamDelta: (t) => {
        mDeltas.push(t);
      },
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {},
    });
    mCtrl.submit("first mistral message");
    await vi.waitFor(() => expect([...mDeltas, ...mMessages].join("\n")).toContain("turn-ok"), {
      timeout: 15_000,
    });
    const mHitsBeforeRemove = mHits.length;
    expect(mHitsBeforeRemove).toBeGreaterThanOrEqual(1);

    await provStore.removeAccount(acct.id);
    mCtrl.submit("second mistral message");
    await vi.waitFor(() => expect(mErrors.length).toBeGreaterThanOrEqual(1), { timeout: 15_000 });
    expect(mHits.length).toBe(mHitsBeforeRemove);
    mCtrl.stop();
  }, 30_000);

  it("never masks env filesystem paths, credential-free URLs, or plain dev identifiers on screen or approval cards", async () => {
    const omegaHome = makeTempDir("omega-pr-c-env-safe-");
    const nonSecrets = {
      TLS_PRIVATE_KEY: "./certs/server-key.pem",
      SSH_PRIVATE_KEY: "/home/dev/.ssh/id_ed25519",
      OAUTH_TOKEN: "https://auth.example.com/oauth/token",
      DB_PASSWORD: "my-local-development-db",
      REDIS_PASSWORD: "redis_dev_01",
    };
    const urlWithCreds = "https://user:supersecretpass99@auth.example.com/oauth";
    await knownSecretValues({
      OMEGA_HOME: omegaHome,
      ...nonSecrets,
      AUTH_SECRET_URL: urlWithCreds,
    });

    for (const value of Object.values(nonSecrets)) {
      expect(isSafeForLiveTerminalMasking(value), `should not mask ${value}`).toBe(false);
    }
    expect(isSafeForLiveTerminalMasking(urlWithCreds)).toBe(true);

    expect(safeTuiText("openssl x509 -in ./certs/server-key.pem")).toContain(
      "./certs/server-key.pem",
    );
    expect(
      safeTuiText("Using /home/dev/.ssh/id_ed25519 and https://auth.example.com/oauth/token"),
    ).toContain("https://auth.example.com/oauth/token");
    expect(safeTuiText("db=my-local-development-db redis=redis_dev_01")).toBe(
      "db=my-local-development-db redis=redis_dev_01",
    );
    expect(safeTuiText(`Leak ${urlWithCreds}`)).not.toContain("supersecretpass99");

    const approvals: string[] = [];
    const wrapped = safeTuiHandlers({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => approvals.push(req.command),
      onModelOptions: () => {},
      onExit: () => {},
    });
    wrapped.onApproval({
      id: "appr-paths",
      command:
        "openssl x509 -in ./certs/server-key.pem && ssh -i /home/dev/.ssh/id_ed25519 host && curl https://auth.example.com/oauth/token",
      risk: "medium",
    });
    expect(approvals[0]).toContain("./certs/server-key.pem");
    expect(approvals[0]).toContain("/home/dev/.ssh/id_ed25519");
    expect(approvals[0]).toContain("https://auth.example.com/oauth/token");
  });

  it("preserves non-gateway provider keys in auth.json on /logout gateway", async () => {
    const omegaHome = makeTempDir("omega-pr-c-gw-preserve-");
    const workspace = makeTempDir("omega-pr-c-gw-preserve-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const openaiKey = ["openai", "keep", "tui", "logout", "55667788"].join("-");
    saveProviderCredential(
      { provider: "openai", authMethod: "api_key", accessToken: openaiKey },
      env,
    );
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: ["gw", "tui", "logout", "99001122"].join("-"),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );

    const invalidate = vi.fn(async () => ({ invalidatedActive: true }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: makeInitialStatus({ vendor: "gateway" }),
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout gateway --yes" }],
      }),
    );

    await vi.waitFor(
      () => {
        expect(loadGatewayAuth(env)).toBeUndefined();
        expect(invalidate).toHaveBeenCalledWith(["gateway", "future-agi"]);
      },
      { timeout: 5_000 },
    );
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);
    inst.unmount();
  });

  it("leaves zero copies of removed keys anywhere under OMEGA_HOME (including .bak files) after /logout mistral and /logout all", async () => {
    const collectFileContents = (root: string): Array<{ file: string; content: string }> => {
      const out: Array<{ file: string; content: string }> = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const full = path.join(dir, entry);
          const st = statSync(full);
          if (st.isDirectory()) {
            walk(full);
          } else if (st.isFile()) {
            out.push({ file: full, content: readFileSync(full, "utf8") });
          }
        }
      };
      walk(root);
      return out;
    };

    // 1. `/logout mistral --yes`: removes mistral from providers.json AND scrubs providers.json.bak.
    const mistralHome = makeTempDir("omega-pr-c-bak-mistral-");
    const mistralWs = makeTempDir("omega-pr-c-bak-mistral-ws-");
    const mistralEnv: NodeJS.ProcessEnv = { HOME: mistralHome, OMEGA_HOME: mistralHome };
    const mistralSecret = ["mistral", "bak", "zero", "residue", "22334455"].join("-");
    const provStore1 = new OmegaProviderStore({ env: mistralEnv });
    await provStore1.addAccount({
      providerId: "mistral",
      label: "Mistral Primary",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(mistralSecret) },
      makeDefault: true,
    });
    // Trigger a second write so providers.json.bak is created containing the mistral key.
    await provStore1.addAccount({
      providerId: "groq",
      label: "Groq Secondary",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(["groq", "stay", "key", "66778899"].join("-")),
      },
    });
    // Simulate an older-version `providers.json.bak` containing the mistral key so we prove
    // `/logout` scrubs legacy backups too (current writeNative never writes secrets to `.bak`).
    writeFileSync(`${provStore1.file}.bak`, readFileSync(provStore1.file, "utf8"), {
      encoding: "utf8",
      mode: 0o600,
    });
    expect(existsSync(`${provStore1.file}.bak`)).toBe(true);

    const inv1 = vi.fn(async () => ({ invalidatedActive: false }));
    const inst1 = render(
      React.createElement(ChatApp, {
        controller: createStubController(inv1),
        initialStatus: makeInitialStatus({ vendor: "mistral" }),
        workspaceRoot: mistralWs,
        env: mistralEnv,
        initialSubmits: [{ text: "/logout mistral --yes" }],
      }),
    );
    await vi.waitFor(
      () => {
        expect(inst1.lastFrame()).toContain("Signed out");
      },
      { timeout: 5_000 },
    );
    inst1.unmount();

    for (const { file, content } of collectFileContents(mistralHome)) {
      expect(content, `removed mistral key still present in ${file}`).not.toContain(mistralSecret);
    }

    // 2. `/logout all --yes`: removes connect.json, providers.json, auth.json AND scrubs all .bak files.
    const allHome = makeTempDir("omega-pr-c-bak-all-");
    const allWs = makeTempDir("omega-pr-c-bak-all-ws-");
    const allEnv: NodeJS.ProcessEnv = { HOME: allHome, OMEGA_HOME: allHome };
    const allMistralKey = ["mistral", "all", "zero", "residue", "77889900"].join("-");
    const allOpenAiKey = ["openai", "all", "zero", "residue", "33445566"].join("-");
    const allGwToken = ["gw", "all", "zero", "residue", "99112233"].join("-");
    const connectStore2 = new OmegaConnectStore({ env: allEnv });
    await connectStore2.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(allOpenAiKey),
    });
    await connectStore2.setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret(["groq", "all", "zero", "residue", "44556677"].join("-")),
    });
    const provStore2 = new OmegaProviderStore({ env: allEnv });
    await provStore2.addAccount({
      providerId: "mistral",
      label: "Mistral All",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(allMistralKey) },
    });
    await provStore2.addAccount({
      providerId: "deepseek",
      label: "Deepseek All",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(["deepseek", "all", "zero", "residue", "11220099"].join("-")),
      },
    });
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: allGwToken,
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      allEnv,
    );
    saveProviderCredential(
      { provider: "openai", authMethod: "api_key", accessToken: allOpenAiKey },
      allEnv,
    );

    const inv2 = vi.fn(async () => ({ invalidatedActive: true }));
    const inst2 = render(
      React.createElement(ChatApp, {
        controller: createStubController(inv2),
        initialStatus: makeInitialStatus({ vendor: "openai" }),
        workspaceRoot: allWs,
        env: allEnv,
        initialSubmits: [{ text: "/logout all --yes" }],
      }),
    );
    await vi.waitFor(
      () => {
        expect(inst2.lastFrame()).toContain("Signed out");
      },
      { timeout: 5_000 },
    );
    inst2.unmount();

    for (const { file, content } of collectFileContents(allHome)) {
      expect(content, `removed mistral key still present in ${file}`).not.toContain(allMistralKey);
      expect(content, `removed openai key still present in ${file}`).not.toContain(allOpenAiKey);
      expect(content, `removed gateway token still present in ${file}`).not.toContain(allGwToken);
    }
  });

  it("surfaces damaged auth.json and 0644 providers.json during TUI /logout without leaking key bytes or printing a plain tick", async () => {
    // 1. `/logout openai --yes` with readable connect.json AND damaged auth.json containing a secret.
    const dmgHome = makeTempDir("omega-pr-c-tui-damaged-auth-");
    const dmgWs = makeTempDir("omega-pr-c-tui-damaged-auth-ws-");
    const dmgEnv: NodeJS.ProcessEnv = { HOME: dmgHome, OMEGA_HOME: dmgHome };
    const connectStore1 = new OmegaConnectStore({ env: dmgEnv });
    await connectStore1.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["openai", "readable", "key", "11223344"].join("-")),
    });
    const leakedToken = ["secret", "never", "leak", "json", "99887766"].join("-");
    writeFileSync(
      path.join(dmgHome, "auth.json"),
      `{"providers":{"openai":{"accessToken":"${leakedToken}`,
      {
        mode: 0o600,
      },
    );

    const inst1 = render(
      React.createElement(ChatApp, {
        controller: createStubController(vi.fn(async () => ({ invalidatedActive: false }))),
        initialStatus: makeInitialStatus({ vendor: "openai" }),
        workspaceRoot: dmgWs,
        env: dmgEnv,
        initialSubmits: [{ text: "/logout openai --yes" }],
      }),
    );
    await vi.waitFor(
      () => {
        const frame = inst1.lastFrame() ?? "";
        expect(frame).toContain("Partial sign-out");
        expect(frame).toContain("auth.json");
        expect(frame).toContain("not valid JSON");
      },
      { timeout: 5_000 },
    );
    const frame1 = inst1.lastFrame() ?? "";
    expect(frame1).not.toContain("✓ Signed out");
    expect(frame1).not.toContain(leakedToken);
    expect((await connectStore1.load()).credentials.openai).toBeUndefined();
    inst1.unmount();

    // 2. `/logout all --yes` with readable connect.json AND chmod 0644 providers.json.
    const permHome = makeTempDir("omega-pr-c-tui-0644-prov-");
    const permWs = makeTempDir("omega-pr-c-tui-0644-prov-ws-");
    const permEnv: NodeJS.ProcessEnv = { HOME: permHome, OMEGA_HOME: permHome };
    const connectStore2 = new OmegaConnectStore({ env: permEnv });
    await connectStore2.setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret(["groq", "readable", "key", "22334455"].join("-")),
    });
    const provStore2 = new OmegaProviderStore({ env: permEnv });
    await provStore2.addAccount({
      providerId: "mistral",
      label: "Mistral 0644",
      authMethod: "api-key",
      material: {
        kind: "api-key",
        secret: new RedactedSecret(["mistral", "perm", "key", "66778899"].join("-")),
      },
    });
    chmodSync(provStore2.file, 0o644);

    const inst2 = render(
      React.createElement(ChatApp, {
        controller: createStubController(vi.fn(async () => ({ invalidatedActive: false }))),
        initialStatus: makeInitialStatus({ vendor: "groq" }),
        workspaceRoot: permWs,
        env: permEnv,
        initialSubmits: [{ text: "/logout all --yes" }],
      }),
    );
    await vi.waitFor(
      () => {
        const frame = inst2.lastFrame() ?? "";
        expect(frame).toContain("Partial sign-out");
        expect(frame).toContain("providers.json");
      },
      { timeout: 5_000 },
    );
    expect(inst2.lastFrame() ?? "").not.toContain("✓ Signed out");
    expect((await connectStore2.load()).credentials.groq).toBeUndefined();
    inst2.unmount();

    // 3. `/logout mistral` when mistral exists ONLY in a 0644 providers.json: never claim "No stored credential found".
    const inst3 = render(
      React.createElement(ChatApp, {
        controller: createStubController(vi.fn(async () => ({ invalidatedActive: false }))),
        initialStatus: makeInitialStatus({ vendor: "mistral" }),
        workspaceRoot: permWs,
        env: permEnv,
        initialSubmits: [{ text: "/logout mistral" }],
      }),
    );
    await vi.waitFor(
      () => {
        const frame = inst3.lastFrame() ?? "";
        expect(frame).toContain("providers.json");
        expect(frame).toContain("Sign-out could not complete");
      },
      { timeout: 5_000 },
    );
    expect(inst3.lastFrame() ?? "").not.toContain("No stored credential found");
    inst3.unmount();
  });

  it("clears project chat.config.json backend pin on CLI omega auth logout --all, gateway, and --claude-token", async () => {
    const makeIo = (env: NodeJS.ProcessEnv, workspaceRoot: string) => {
      let out = "";
      let err = "";
      return {
        io: {
          stdout: {
            write: (s: string) => {
              out += s;
              return true;
            },
          },
          stderr: {
            write: (s: string) => {
              err += s;
              return true;
            },
          },
          env,
          workspaceRoot,
        },
        stdout: () => out,
        stderr: () => err,
      };
    };

    // 1. `omega auth logout --all` clears project gateway/openai pin.
    const home1 = makeTempDir("omega-pr-c-cli-all-");
    const ws1 = makeTempDir("omega-pr-c-cli-all-ws-");
    const env1: NodeJS.ProcessEnv = { HOME: home1, OMEGA_HOME: home1 };
    const store1 = new OmegaConnectStore({ env: env1 });
    await store1.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["openai", "pin", "all", "11223344"].join("-")),
    });
    const cfgDir1 = path.join(ws1, ".omega");
    mkdirSync(cfgDir1, { recursive: true });
    const cfg1 = path.join(cfgDir1, "chat.config.json");
    writeFileSync(cfg1, JSON.stringify({ backend: "openai", model: "gpt-5.4", verbose: true }));
    const { io: io1 } = makeIo(env1, ws1);
    expect(await authCommand(["logout", "--all"], io1)).toBe(0);
    const parsed1 = JSON.parse(readFileSync(cfg1, "utf8")) as Record<string, unknown>;
    expect(parsed1.backend).toBeUndefined();
    expect(parsed1.model).toBeUndefined();
    expect(parsed1.verbose).toBe(true);

    // 2. `omega auth logout gateway` clears project gateway pin.
    const home2 = makeTempDir("omega-pr-c-cli-gw-");
    const ws2 = makeTempDir("omega-pr-c-cli-gw-ws-");
    const env2: NodeJS.ProcessEnv = { HOME: home2, OMEGA_HOME: home2 };
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:49997",
        authMode: "device",
        accessToken: ["gw", "pin", "logout", "55667788"].join("-"),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env2,
    );
    const cfgDir2 = path.join(ws2, ".omega");
    mkdirSync(cfgDir2, { recursive: true });
    const cfg2 = path.join(cfgDir2, "chat.config.json");
    writeFileSync(cfg2, JSON.stringify({ backend: "gateway", model: "openai/gpt-5-mini" }));
    const { io: io2 } = makeIo(env2, ws2);
    expect(await authCommand(["logout", "gateway"], io2)).toBe(0);
    const parsed2 = JSON.parse(readFileSync(cfg2, "utf8")) as Record<string, unknown>;
    expect(parsed2.backend).toBeUndefined();
    expect(parsed2.model).toBeUndefined();
  });

  it("enforces managed model policy tightened mid-session at provider rebind sites", async () => {
    const home = makeTempDir("omega-pr-c-policy-rebind-");
    const ws = makeTempDir("omega-pr-c-policy-rebind-ws-");
    const policyFile = path.join(home, "managed-settings.json");
    writeFileSync(policyFile, JSON.stringify({}), { encoding: "utf8", mode: 0o600 });
    setManagedSettingsSystemPathForTests(policyFile);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OMEGA_HOME: home,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const store = new OmegaConnectStore({ env });
    const key1 = ["sk", "policy", "rebind", "first", "11112222"].join("-");
    const key2 = ["sk", "policy", "rebind", "second", "33334444"].join("-");
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(key1),
    });

    const hits: string[] = [];
    const stubFetch = (async (input: RequestInfo | URL) => {
      hits.push(String(input instanceof Request ? input.url : input));
      return new Response(
        JSON.stringify({
          id: "cmpl-1",
          model: "gpt-5-mini",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const messages: string[] = [];
    const controller = createLiveTuiController({
      args: ["--no-society-auto", "--backend", "openai", "--model", "gpt-5-mini"],
      workspaceRoot: ws,
      io: { env, fetch: stubFetch },
    });
    try {
      await controller.start({
        onMessage: (m) => {
          messages.push(m.text);
        },
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: () => {},
        onModelOptions: () => {},
        onExit: () => {},
      });

      // Tighten managed policy mid-session and rotate key so rebind runs in invalidateCredentials and pre-turn.
      writeFileSync(policyFile, JSON.stringify({ models: { denylist: ["openai/*"] } }), {
        encoding: "utf8",
        mode: 0o600,
      });
      await store.setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(key2),
      });

      const inv = await controller.invalidateCredentials?.(["openai"]);
      expect(inv?.invalidatedActive).toBe(true);
      expect(inv?.note).toMatch(/managed|policy|blocked/i);

      const hitsBefore = hits.length;
      controller.submit("ping after policy tighten");
      await vi.waitFor(() => expect(messages.join("\n")).toMatch(/blocked by managed policy/i), {
        timeout: 10_000,
      });
      expect(hits.length).toBe(hitsBefore);
    } finally {
      await controller.stop?.();
    }
  });

  it("handles built-in Bedrock and other non-stored-account routes without false removal, while still invalidating a custom bedrock provider", async () => {
    const home = makeTempDir("omega-pr-c-bedrock-");
    const baseEnv: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home };

    // Built-in Bedrock with AWS access keys: present, and rotating keys triggers a changed fingerprint.
    const awsKeyEnv1: NodeJS.ProcessEnv = {
      ...baseEnv,
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLEROUTE1111",
      AWS_SECRET_ACCESS_KEY: ["aws", "secret", "first", "111122223333"].join("-"),
      AWS_REGION: "us-east-1",
    };
    const awsSnap1 = await resolveLiveCredentialSnapshot("bedrock", awsKeyEnv1);
    expect(awsSnap1.present).toBe(true);
    expect(awsSnap1.source).toBe("env");
    const awsKeyEnv2: NodeJS.ProcessEnv = {
      ...awsKeyEnv1,
      AWS_SECRET_ACCESS_KEY: ["aws", "secret", "second", "444455556666"].join("-"),
    };
    const awsRotated = await checkLiveCredentialBeforeTurn({
      vendor: "bedrock",
      previousSnapshot: awsSnap1,
      env: awsKeyEnv2,
    });
    expect(awsRotated.status).toBe("changed");

    // Built-in Bedrock with AWS_BEARER_TOKEN_BEDROCK: present, and rotating the bearer token triggers changed.
    const bearerEnv1: NodeJS.ProcessEnv = {
      ...baseEnv,
      AWS_BEARER_TOKEN_BEDROCK: ["bedrock", "bearer", "first", "99887766"].join("-"),
    };
    const bearerSnap1 = await resolveLiveCredentialSnapshot("bedrock", bearerEnv1);
    expect(bearerSnap1.present).toBe(true);
    expect(bearerSnap1.source).toBe("env");
    const bearerRotated = await checkLiveCredentialBeforeTurn({
      vendor: "bedrock",
      previousSnapshot: bearerSnap1,
      env: {
        ...baseEnv,
        AWS_BEARER_TOKEN_BEDROCK: ["bedrock", "bearer", "second", "55443322"].join("-"),
      },
    });
    expect(bearerRotated.status).toBe("changed");

    // Built-in Bedrock with ambient AWS profile / IAM role (no explicit key env vars): never falsely rejected.
    const ambientSnap = await resolveLiveCredentialSnapshot("bedrock", baseEnv);
    expect(ambientSnap.present).toBe(true);
    const ambientCheck = await checkLiveCredentialBeforeTurn({
      vendor: "bedrock",
      previousSnapshot: ambientSnap,
      env: baseEnv,
    });
    expect(ambientCheck.status).toBe("unchanged");

    // Custom provider named "bedrock" in models.json: keeps custom invalidation when its key is removed.
    const customHome = makeTempDir("omega-pr-c-custom-bedrock-");
    const customEnvWithKey: NodeJS.ProcessEnv = {
      HOME: customHome,
      OMEGA_HOME: customHome,
      CUSTOM_BEDROCK_PROXY_KEY: ["sk", "custom", "bedrock", "12345678"].join("-"),
    };
    writeFileSync(
      path.join(customHome, "models.json"),
      JSON.stringify({
        version: 1,
        providers: {
          bedrock: {
            baseUrl: "https://proxy.example.test/v1",
            auth: { env: "CUSTOM_BEDROCK_PROXY_KEY" },
          },
        },
        models: [{ id: "custom-bedrock-1", provider: "bedrock" }],
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    const customSnap = await resolveLiveCredentialSnapshot("bedrock", customEnvWithKey);
    expect(customSnap.present).toBe(true);
    expect(customSnap.source).toBe("custom");
    const customAfterRemoval = await checkLiveCredentialBeforeTurn({
      vendor: "bedrock",
      previousSnapshot: customSnap,
      env: { HOME: customHome, OMEGA_HOME: customHome },
    });
    expect(customAfterRemoval.status).toBe("removed");

    // Custom provider named "google-vertex" is NOT built-in Vertex and keeps custom invalidation.
    const customVertexHome = makeTempDir("omega-pr-c-custom-google-vertex-");
    const customVertexEnvWithKey: NodeJS.ProcessEnv = {
      HOME: customVertexHome,
      OMEGA_HOME: customVertexHome,
      CUSTOM_GOOGLE_VERTEX_KEY: ["sk", "custom", "gvertex", "87654321"].join("-"),
    };
    writeFileSync(
      path.join(customVertexHome, "models.json"),
      JSON.stringify({
        version: 1,
        providers: {
          "google-vertex": {
            baseUrl: "https://gvertex.example.test/v1",
            auth: { env: "CUSTOM_GOOGLE_VERTEX_KEY" },
          },
        },
        models: [{ id: "custom-gvertex-1", provider: "google-vertex" }],
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    const customVertexSnap = await resolveLiveCredentialSnapshot(
      "google-vertex",
      customVertexEnvWithKey,
    );
    expect(customVertexSnap.present).toBe(true);
    expect(customVertexSnap.source).toBe("custom");
    const customVertexAfterRemoval = await checkLiveCredentialBeforeTurn({
      vendor: "google-vertex",
      previousSnapshot: customVertexSnap,
      env: { HOME: customVertexHome, OMEGA_HOME: customVertexHome },
    });
    expect(customVertexAfterRemoval.status).toBe("removed");

    // Built-in Vertex aliases, keyless local servers, and keyless custom servers (e.g. local vLLM) stay present.
    for (const vertexAlias of ["vertex", "vertex-ai", "gcp-vertex"]) {
      const snap = await resolveLiveCredentialSnapshot(vertexAlias, baseEnv);
      expect(snap.present).toBe(true);
    }
    for (const localVendor of ["ollama", "lmstudio"]) {
      const snap = await resolveLiveCredentialSnapshot(localVendor, baseEnv);
      expect(snap.present).toBe(true);
      expect(snap.source).toBe("local");
    }
    const vllmHome = makeTempDir("omega-pr-c-vllm-");
    writeFileSync(
      path.join(vllmHome, "models.json"),
      JSON.stringify({
        version: 1,
        providers: {
          "local-vllm": {
            baseUrl: "http://127.0.0.1:8000/v1",
            auth: "none",
          },
        },
        models: [{ id: "local-vllm-model", provider: "local-vllm" }],
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    const vllmSnap = await resolveLiveCredentialSnapshot("local-vllm", {
      HOME: vllmHome,
      OMEGA_HOME: vllmHome,
    });
    expect(vllmSnap.present).toBe(true);
    expect(vllmSnap.source).toBe("custom");
  });

  it("fingerprints every usable account in a providers.json quota chain so removing or rotating a secondary account triggers rebind", async () => {
    const home = makeTempDir("omega-pr-c-quota-chain-");
    const env: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home };
    const providerStore = new OmegaProviderStore({ env, dir: home });

    const keyA = ["sk", "chain", "accountA", "111122223333"].join("-");
    const keyB = ["sk", "chain", "accountB", "444455556666"].join("-");
    const keyBRotated = ["sk", "chain", "accountB", "777788889999"].join("-");

    const acctA = await providerStore.addAccount({
      providerId: "openai",
      label: "primary",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyA) },
      makeDefault: true,
    });
    const acctB = await providerStore.addAccount({
      providerId: "openai",
      label: "secondary",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyB) },
    });

    const snapInitial = await resolveLiveCredentialSnapshot("openai", env);
    expect(snapInitial.present).toBe(true);
    expect(snapInitial.source).toBe("store");
    expect(snapInitial.fingerprint).not.toContain(keyA);
    expect(snapInitial.fingerprint).not.toContain(keyB);

    // Case A: Account A is in cooldown / first, B answers, then user removes B -> fingerprint MUST change.
    await providerStore.removeAccount(acctB.id);
    const afterRemoveB = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snapInitial,
      env,
    });
    expect(afterRemoveB.status).toBe("changed");

    // Case B: Account A answers, B is re-added and then rotated -> fingerprint MUST change so A's 402 failover cannot use old B.
    const acctB2 = await providerStore.addAccount({
      providerId: "openai",
      label: "secondary-v2",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyB) },
    });
    const snapWithB2 = await resolveLiveCredentialSnapshot("openai", env);
    expect(snapWithB2.present).toBe(true);
    await providerStore.removeAccount(acctB2.id);
    await providerStore.addAccount({
      providerId: "openai",
      label: "secondary-v2",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyBRotated) },
    });
    const afterRotateB = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snapWithB2,
      env,
    });
    expect(afterRotateB.status).toBe("changed");

    // Removing all remaining accounts transitions to "removed".
    for (const remaining of await providerStore.accountsFor("openai")) {
      await providerStore.removeAccount(remaining.id);
    }
    const afterRemoveAll = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: afterRotateB.status === "changed" ? afterRotateB.snapshot : snapWithB2,
      env,
    });
    expect(afterRemoveAll.status).toBe("removed");
    expect(acctA.id).toBeTruthy();
  });

  it("does not confirm sign-out on keypress while resource manager and logout confirm are both open", async () => {
    const home = makeTempDir("omega-pr-c-rm-overlay-");
    const ws = makeTempDir("omega-pr-c-rm-overlay-ws-");
    const env: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home };
    const store = new OmegaConnectStore({ env });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["sk", "rm", "overlay", "stay", "77889900"].join("-")),
    });

    const invalidate = vi.fn(async () => ({ invalidatedActive: false }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: makeInitialStatus({ vendor: "openai" }),
        workspaceRoot: ws,
        env,
        initialSubmits: [{ text: "/logout openai" }, { text: "/manage" }],
      }),
    );

    await vi.waitFor(
      () => {
        expect(inst.lastFrame()).toMatch(/manage|resources|sessions/i);
      },
      { timeout: 5_000 },
    );

    inst.stdin.write("y");
    await new Promise((r) => setTimeout(r, 150));

    expect((await store.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    inst.unmount();
  });

  it("handles snowflake-cortex credentials cleanly across env and stored sources", async () => {
    const home = makeTempDir("omega-pr-c-snowflake-");
    const envPat1: NodeJS.ProcessEnv = {
      HOME: home,
      OMEGA_HOME: home,
      SNOWFLAKE_ACCOUNT: "acme-west",
      SNOWFLAKE_CORTEX_PAT: ["sf", "pat", "first", "112233445566"].join("-"),
    };
    const snapCanonical = await resolveLiveCredentialSnapshot("snowflake-cortex", envPat1);
    expect(snapCanonical.present).toBe(true);
    expect(snapCanonical.source).toBe("env");

    const rotated = await checkLiveCredentialBeforeTurn({
      vendor: "snowflake-cortex",
      previousSnapshot: snapCanonical,
      env: {
        ...envPat1,
        SNOWFLAKE_CORTEX_PAT: ["sf", "pat", "second", "665544332211"].join("-"),
      },
    });
    expect(rotated.status).toBe("changed");

    const removed = await checkLiveCredentialBeforeTurn({
      vendor: "snowflake-cortex",
      previousSnapshot: rotated.status === "changed" ? rotated.snapshot : snapCanonical,
      env: { HOME: home, OMEGA_HOME: home, SNOWFLAKE_ACCOUNT: "acme-west" },
    });
    expect(removed.status).toBe("removed");
  });

  it("preserves the launch --org flag on credential rebind under managed forceOrgId policy", async () => {
    const home = makeTempDir("omega-pr-c-org-flag-rebind-");
    const ws = makeTempDir("omega-pr-c-org-flag-rebind-ws-");
    const policyFile = path.join(home, "managed-settings.json");
    writeFileSync(
      policyFile,
      JSON.stringify({ auth: { forceOrgId: "acme", allowedProviders: ["openai"] } }),
      { encoding: "utf8", mode: 0o600 },
    );
    setManagedSettingsSystemPathForTests(policyFile);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OMEGA_HOME: home,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const store = new OmegaConnectStore({ env });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["sk", "orgflag", "first", "11112222"].join("-")),
    });

    const sentAuthHeaders: string[] = [];
    const stubFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sentAuthHeaders.push(auth);
      const text = "org-ok";
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { stream?: boolean }) : {};
      if (url.includes("/responses")) {
        if (parsed.stream === true) {
          const sse =
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n` +
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-org", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "resp-org",
            status: "completed",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
            ],
            output_text: text,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "cmpl-org",
          model: "gpt-5-mini",
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const messages: string[] = [];
    const controller = createLiveTuiController({
      args: ["--no-society-auto", "--backend", "openai", "--model", "gpt-5-mini", "--org", "acme"],
      workspaceRoot: ws,
      io: { env, fetch: stubFetch },
    });
    try {
      await controller.start({
        onMessage: (m) => {
          messages.push(m.text);
        },
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: () => {},
        onModelOptions: () => {},
        onExit: () => {},
      });

      const rotatedKey = ["sk", "orgflag", "second", "33334444"].join("-");
      await store.setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(rotatedKey),
      });

      const inv = await controller.invalidateCredentials?.(["openai"]);
      expect(inv?.invalidatedActive).toBe(true);
      expect(inv?.note).not.toMatch(/managed policy|requires organization/i);

      controller.submit("ping after rotate with --org");
      await vi.waitFor(() => expect(messages.join("\n")).toContain("org-ok"), { timeout: 10_000 });
      expect(sentAuthHeaders.at(-1)).toContain(rotatedKey);
    } finally {
      await controller.stop?.();
    }
  });

  it("refuses mid-turn quota failover to a secondary account removed or rotated after the turn began", async () => {
    const home = makeTempDir("omega-pr-c-midturn-failover-");
    const env: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home };
    const providerStore = new OmegaProviderStore({ env, dir: home });

    const keyA = ["sk", "midturn", "acctA", "111122223333"].join("-");
    const keyB = ["sk", "midturn", "acctB", "444455556666"].join("-");

    await providerStore.addAccount({
      providerId: "openai",
      label: "primary",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyA) },
      makeDefault: true,
    });
    const acctB = await providerStore.addAccount({
      providerId: "openai",
      label: "secondary",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(keyB) },
    });

    const sentHeaders: string[] = [];
    const stubFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sentHeaders.push(auth);
      if (auth.includes(keyA)) {
        // Simulate B being removed mid-turn right before A returns 402 quota exhaustion.
        await providerStore.removeAccount(acctB.id);
        return new Response(JSON.stringify({ error: { message: "insufficient_quota" } }), {
          status: 402,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "cmpl-b",
          model: "gpt-5-mini",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "should-not-send-b" },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const resolved = await resolveConnectBackend({
      vendor: "openai",
      model: "gpt-5-mini",
      env,
      fetch: stubFetch,
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    await expect(
      resolved.provider.generate({
        agent: {
          id: "midturn-failover-test",
          name: "Midturn Failover Test",
          instructions: "Reply briefly.",
          model: resolved.model,
        },
        messages: [{ role: "user", content: "hello" }],
        tools: [],
        modalities: ["text"],
      }),
    ).rejects.toThrow(/removed or changed/i);
    expect(sentHeaders.some((h) => h.includes(keyB))).toBe(false);
  });

  it("enforces managed auth.allowedProviders and auth.forceLoginMethod on live credential rebind", async () => {
    const home = makeTempDir("omega-pr-c-auth-policy-rebind-");
    const ws = makeTempDir("omega-pr-c-auth-policy-rebind-ws-");
    const policyFile = path.join(home, "managed-settings.json");
    writeFileSync(policyFile, JSON.stringify({}), { encoding: "utf8", mode: 0o600 });
    setManagedSettingsSystemPathForTests(policyFile);
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      OMEGA_HOME: home,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    };
    const store = new OmegaConnectStore({ env });
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["sk", "authpol", "first", "11112222"].join("-")),
    });

    const hits: string[] = [];
    const stubFetch = (async (input: RequestInfo | URL) => {
      hits.push(String(input instanceof Request ? input.url : input));
      return new Response(
        JSON.stringify({
          id: "cmpl-1",
          model: "gpt-5-mini",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const messages: string[] = [];
    const controller = createLiveTuiController({
      args: ["--no-society-auto", "--backend", "openai", "--model", "gpt-5-mini"],
      workspaceRoot: ws,
      io: { env, fetch: stubFetch },
    });
    try {
      await controller.start({
        onMessage: (m) => {
          messages.push(m.text);
        },
        onStreamDelta: () => {},
        onStreamEnd: () => {},
        onTool: () => {},
        onThinking: () => {},
        onStatus: () => {},
        onApproval: () => {},
        onModelOptions: () => {},
        onExit: () => {},
      });

      // Tighten managed auth policy to require oauth-browser while rotating to a new API key.
      writeFileSync(
        policyFile,
        JSON.stringify({
          auth: { forceLoginMethod: "oauth-browser", allowedProviders: ["openai"] },
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      await store.setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(["sk", "authpol", "second", "33334444"].join("-")),
      });

      const inv = await controller.invalidateCredentials?.(["openai"]);
      expect(inv?.invalidatedActive).toBe(true);
      expect(inv?.note).toMatch(/managed policy|oauth-browser/i);

      const hitsBefore = hits.length;
      controller.submit("ping after auth policy tighten");
      await vi.waitFor(() => expect(messages.join("\n")).toMatch(/blocked by managed policy/i), {
        timeout: 10_000,
      });
      expect(hits.length).toBe(hitsBefore);
    } finally {
      await controller.stop?.();
    }
  });

  it("infers active managed login method from connect.json authMode", async () => {
    const home = makeTempDir("omega-pr-c-infer-authmode-");
    const env: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home };
    const store = new OmegaConnectStore({ env });

    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret(["oauth", "token", "infer", "11112222"].join("-")),
    });
    expect(inferActiveManagedLoginMethod({ backend: "openai", env })).toBe("oauth-browser");

    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(["sk", "apikey", "infer", "33334444"].join("-")),
    });
    expect(inferActiveManagedLoginMethod({ backend: "openai", env })).toBe("api-key");
  });
});
