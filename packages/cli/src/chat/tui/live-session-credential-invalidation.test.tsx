import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decorateTurnError } from "../auth-error-hint.js";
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

    await vi.waitFor(() => {
      expect(inst.lastFrame()).toContain("Confirm sign-out");
    }, { timeout: 5_000 });
    // Credential is still on disk before confirmation.
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();

    // Bare Enter cancels instead of deleting the key.
    inst.stdin.write("\r");
    await vi.waitFor(() => {
      expect(inst.lastFrame()).toContain("Sign-out cancelled");
    }, { timeout: 5_000 });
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

    await vi.waitFor(() => {
      expect(inst.lastFrame()).toContain("Confirm sign-out");
    }, { timeout: 5_000 });

    // An approval card takes over the screen; typing 'y' must NOT delete the stored key.
    liveHandlers?.onApproval({
      id: "appr-cover-1",
      command: "echo hello",
      risk: "low",
    });
    await vi.waitFor(() => {
      expect(inst.lastFrame()).toContain("echo hello");
    }, { timeout: 5_000 });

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

    await vi.waitFor(() => {
      expect(inst.lastFrame()).toContain("openai credential");
    }, { timeout: 5_000 });
    inst.stdin.write("y");
    await vi.waitFor(async () => {
      expect((await connectStore.load()).credentials.openai).toBeUndefined();
      expect(invalidate).toHaveBeenCalledWith(["openai"]);
    }, { timeout: 5_000 });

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

    await vi.waitFor(async () => {
      const remaining = (await providerStore.list()).accounts.filter(
        (a) => a.provenance !== "connect-v1",
      );
      expect(remaining).toHaveLength(0);
      expect(invalidate).toHaveBeenCalled();
    }, { timeout: 5_000 });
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

    // Real controller turn on `--backend gateway` and `--backend openai` with AGENTCC_API_KEY only.
    const makeStubFetch = (hits: string[], replyText: string) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        hits.push(url);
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
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { stream?: boolean }) : {};
        if (url.includes("/responses")) {
          if (parsed.stream === true) {
            const sse =
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: replyText })}\n\n` +
              `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }] } })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(
            JSON.stringify({
              id: "resp-1",
              status: "completed",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
              output_text: replyText,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.stream === true) {
          const sse =
            `data: ${JSON.stringify({ id: "cmpl-1", model: "openai/gpt-5-mini", choices: [{ index: 0, delta: { content: replyText }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "cmpl-1",
            model: "openai/gpt-5-mini",
            choices: [{ index: 0, message: { role: "assistant", content: replyText }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

    for (const [backend, model] of [
      ["gateway", "openai/gpt-5-mini"],
      ["openai", "gpt-5-mini"],
    ] as const) {
      const workspace = makeTempDir(`omega-pr-c-onekey-ws-${backend}-`);
      const hits: string[] = [];
      const errors: string[] = [];
      const deltas: string[] = [];
      const messages: string[] = [];
      const controller = createLiveTuiController({
        args: ["--no-society-auto", "--backend", backend, "--model", model],
        workspaceRoot: workspace,
        io: {
          env: {
            ...env,
            OMEGA_MODELS_DEV_REFRESH: "0",
            OMEGA_NO_UPDATE_CHECK: "1",
          } as NodeJS.ProcessEnv,
          fetch: makeStubFetch(hits, "one-key-ok"),
        },
      });
      await controller.start({
        onMessage: (m) => {
          messages.push(m.text);
          if (m.role === "system" && /signed out|removed|credentials|failed|error/i.test(m.text)) {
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
      controller.submit("ping one-key");
      await vi.waitFor(
        () => expect([...deltas, ...messages].join("\n")).toContain("one-key-ok"),
        { timeout: 15_000 },
      );
      expect(errors).toEqual([]);
      expect(hits.length).toBeGreaterThanOrEqual(1);
      controller.stop();
    }
  }, 30_000);

  it("invalidates default gateway route (plain omega chat) on /logout gateway and canonical --model mistral/... on key removal", async () => {
    const makeChatFetch = (hits: string[]) =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        hits.push(url);
        if (url.endsWith("/models") || url.includes("/models?")) {
          return new Response(
            JSON.stringify({ object: "list", data: [{ id: "openai/gpt-5-mini" }, { id: "mistral/mistral-large-latest" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const rawBody = typeof init?.body === "string" ? init.body : "";
        const parsed = rawBody.length > 0 ? (JSON.parse(rawBody) as { stream?: boolean }) : {};
        if (url.includes("/responses")) {
          if (parsed.stream === true) {
            const sse =
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "turn-ok" })}\n\n` +
              `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-2", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "turn-ok" }] }] } })}\n\n`;
            return new Response(sse, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(
            JSON.stringify({
              id: "resp-2",
              status: "completed",
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "turn-ok" }] }],
              output_text: "turn-ok",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (parsed.stream === true) {
          const sse =
            `data: ${JSON.stringify({ id: "cmpl-2", model: "test-model", choices: [{ index: 0, delta: { content: "turn-ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            id: "cmpl-2",
            model: "test-model",
            choices: [{ index: 0, message: { role: "assistant", content: "turn-ok" }, finish_reason: "stop" }],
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
    saveGatewayAuth(
      {
        gatewayUrl: "http://127.0.0.1:49998",
        authMode: "device",
        accessToken: ["gw", "default", "route", "token", "11223344"].join("-"),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      gwEnv,
    );
    const gwHits: string[] = [];
    const gwErrors: string[] = [];
    const gwDeltas: string[] = [];
    const gwMessages: string[] = [];
    const gwCtrl = createLiveTuiController({
      args: ["--no-society-auto"],
      workspaceRoot: gwWs,
      io: { env: gwEnv, fetch: makeChatFetch(gwHits) },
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
    gwCtrl.submit("first message");
    await vi.waitFor(
      () => expect([...gwDeltas, ...gwMessages].join("\n")).toContain("turn-ok"),
      { timeout: 15_000 },
    );
    const hitsBeforeLogout = gwHits.length;
    expect(hitsBeforeLogout).toBeGreaterThanOrEqual(1);

    clearGatewayAuth(gwEnv);
    const inv = await gwCtrl.invalidateCredentials?.(["gateway", "future-agi"]);
    expect(inv?.invalidatedActive).toBe(true);

    gwCtrl.submit("second message after logout");
    await vi.waitFor(() => expect(gwErrors.length).toBeGreaterThanOrEqual(1), { timeout: 15_000 });
    expect(gwHits.length).toBe(hitsBeforeLogout);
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
    const mHits: string[] = [];
    const mErrors: string[] = [];
    const mDeltas: string[] = [];
    const mMessages: string[] = [];
    const mCtrl = createLiveTuiController({
      args: ["--no-society-auto", "--model", "mistral/mistral-large-latest"],
      workspaceRoot: mistralWs,
      io: { env: mistralEnv, fetch: makeChatFetch(mHits) },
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
    await vi.waitFor(
      () => expect([...mDeltas, ...mMessages].join("\n")).toContain("turn-ok"),
      { timeout: 15_000 },
    );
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

    expect(safeTuiText("openssl x509 -in ./certs/server-key.pem")).toContain("./certs/server-key.pem");
    expect(safeTuiText("Using /home/dev/.ssh/id_ed25519 and https://auth.example.com/oauth/token")).toContain(
      "https://auth.example.com/oauth/token",
    );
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

    await vi.waitFor(() => {
      expect(loadGatewayAuth(env)).toBeUndefined();
      expect(invalidate).toHaveBeenCalledWith(["gateway", "future-agi"]);
    }, { timeout: 5_000 });
    expect(getProviderCredential("openai", env)?.accessToken).toBe(openaiKey);
    inst.unmount();
  });
});
