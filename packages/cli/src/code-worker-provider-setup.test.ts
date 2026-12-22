import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createRetryingModelProvider } from "@omega/core";
import {
  codeWorkerProviderFromArgs,
  shouldForceCodexHttp1ForCodeWorker,
  verifiedCodeWorkerReleaseProviderRoute,
} from "./code-worker-provider-setup.js";
import { OmegaConnectStore } from "./connect/store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";

describe("code-worker provider setup", () => {
  it("uses lifecycle-observable HTTP/1 for validated release turns", () => {
    expect(shouldForceCodexHttp1ForCodeWorker({}, true)).toBe(true);
    expect(shouldForceCodexHttp1ForCodeWorker({}, false)).toBe(false);
    expect(shouldForceCodexHttp1ForCodeWorker({ OMEGA_CODEX_FORCE_HTTP1: "1" }, false)).toBe(true);
  });

  it("keeps release provider authority host-owned and constructor-issued", async () => {
    let normalSignal: AbortSignal | undefined;
    const normalProvider = await codeWorkerProviderFromArgs([], {
      env: { OPENAI_API_KEY: "normal-key" },
      fetch: async (_url, init) => {
        normalSignal = init?.signal as AbortSignal | undefined;
        return chatResponse("normal response");
      }
    });
    await normalProvider.generate(modelRequest("normal timeout"));
    expect(normalSignal).toBeInstanceOf(AbortSignal);

    const releaseEnv = {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      OMEGA_CODE_WORKER_OAUTH_TOKEN: "release-oauth-token",
      OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "release-account",
    };
    await expect(codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra",
      "--reasoning-effort", "xhigh",
    ], { env: releaseEnv })).rejects.toThrow("authority must come from the host process environment");

    await withProcessEnv(releaseEnv, async () => {
      const releaseProvider = await codeWorkerProviderFromArgs([
        "--provider", "openai",
        "--auth-mode", "oauth",
        "--model", "gpt-5.6-terra",
        "--reasoning-effort", "xhigh",
      ], {});
      expect(verifiedCodeWorkerReleaseProviderRoute(releaseProvider)).toMatchObject({
        providerId: "gpt-5.6-terra",
        authMode: "oauth",
        reasoningEffort: "xhigh",
      });
      expect(inspect(releaseProvider)).not.toContain("timeoutMs");

      await expect(codeWorkerProviderFromArgs([
        "--provider", "openai",
        "--model", "gpt-5.6-terra",
        "--reasoning-effort", "xhigh",
      ], {})).rejects.toThrow("requires explicit OpenAI OAuth authentication");
      for (const provider of ["echo", "anthropic"]) {
        await expect(codeWorkerProviderFromArgs([
          "--provider", provider,
          "--auth-mode", "oauth",
          "--model", "gpt-5.6-terra",
          "--reasoning-effort", "xhigh",
        ], {})).rejects.toThrow("requires the OpenAI provider");
      }
      await expect(codeWorkerProviderFromArgs([
        "--provider", "openai",
        "--auth-mode", "oauth",
        "--model", "gpt-5.6-terra",
        "--reasoning-effort", "xhigh",
        "--llm-call-timeout-ms", "1",
      ], {})).rejects.toThrow("prohibits --llm-call-timeout-ms");
    });
    await expect(codeWorkerProviderFromArgs(["--provider", "echo"], {
      env: {
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      }
    })).resolves.toMatchObject({ id: "echo" });
  });

  it("keeps ordinary OMEGA_TB timeout input on the normal provider path without activating release mode", async () => {
    let signal: AbortSignal | undefined;
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--model", "gpt-4o-mini",
    ], {
      env: {
        OPENAI_API_KEY: "normal-key",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "25",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      },
      fetch: async (_url, init) => {
        signal = init?.signal as AbortSignal | undefined;
        return chatResponse("normal tuned response");
      },
    });

    await provider.generate(modelRequest("normal benchmark tuning"));
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("returns the local echo provider for echo flags", async () => {
    const provider = await codeWorkerProviderFromArgs(["--provider", "echo"], { env: {} });
    const response = await provider.generate(modelRequest("echo this"));

    expect(provider.id).toBe("echo");
    expect(response.content).toBe("Echo: echo this");
    await expect(codeWorkerProviderFromArgs(["--echo"], { env: {} })).resolves.toMatchObject({ id: "echo" });
  });

  it("loads chat-compatible provider config from env-file and redacts through provider headers only", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-provider-"));
    try {
      const envFile = path.join(tmp, ".env");
      await writeFile(envFile, [
        "export OMEGA_CODE_WORKER_BASE_URL=https://models.test/v1",
        "OMEGA_CODE_WORKER_MODEL=code-worker-frontier",
        "TEST_CODE_WORKER_API_KEY=secret-code-worker-key"
      ].join("\n"), "utf8");

      let requestUrl = "";
      let authHeader = "";
      let requestBody: any;
      const provider = await codeWorkerProviderFromArgs([
        "--env-file",
        envFile,
        "--api-key-env",
        "TEST_CODE_WORKER_API_KEY"
      ], {
        env: {
          OMEGA_CODE_WORKER_MODEL: "stale-model",
          OMEGA_CODE_WORKER_BASE_URL: "https://stale.test/v1"
        },
        fetch: async (url, init) => {
          requestUrl = String(url);
          authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
          requestBody = JSON.parse(String(init?.body));
          return chatResponse("env-file provider ready");
        }
      });

      const response = await provider.generate(modelRequest("report status"));

      expect(provider.id).toBe("omega-code-worker-model");
      expect(response.content).toBe("env-file provider ready");
      expect(requestUrl).toBe("https://models.test/v1/chat/completions");
      expect(authHeader).toBe("Bearer secret-code-worker-key");
      expect(requestBody).toMatchObject({
        model: "code-worker-frontier",
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "user", content: "report status" })
        ])
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("lets explicit provider args override env configuration", async () => {
    let requestUrl = "";
    let authHeader = "";
    let requestBody: any;
    const provider = await codeWorkerProviderFromArgs([
      "--provider-id",
      "worker-provider",
      "--model",
      "explicit-model",
      "--base-url",
      "https://explicit.test/v1",
      "--api-key",
      "explicit-secret"
    ], {
      env: {
        OMEGA_CODE_WORKER_MODEL: "env-model",
        OMEGA_CODE_WORKER_BASE_URL: "https://env.test/v1",
        OPENAI_API_KEY: "env-secret"
      },
      fetch: async (url, init) => {
        requestUrl = String(url);
        authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
        requestBody = JSON.parse(String(init?.body));
        return chatResponse("explicit provider ready");
      }
    });

    await provider.generate(modelRequest("use explicit config"));

    expect(provider.id).toBe("worker-provider");
    expect(requestUrl).toBe("https://explicit.test/v1/chat/completions");
    expect(authHeader).toBe("Bearer explicit-secret");
    expect(requestBody.model).toBe("explicit-model");
  });

  it("fails closed for missing default OpenAI credentials unless explicitly allowed", async () => {
    await expect(codeWorkerProviderFromArgs([], { env: {} })).rejects.toThrow(
      "Missing OPENAI_API_KEY. Set it, pass --api-key-env, or run with --provider echo for a local smoke test."
    );

    let authHeader = "not-called";
    const provider = await codeWorkerProviderFromArgs(["--allow-missing-api-key"], {
      env: {},
      fetch: async (_url, init) => {
        authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
        return chatResponse("allowed without key");
      }
    });

    await provider.generate(modelRequest("missing key allowed"));
    expect(authHeader).toBe("");
  });

  it("allows custom compatible endpoints without credentials", async () => {
    let authHeader = "not-called";
    const provider = await codeWorkerProviderFromArgs([
      "--base-url",
      "http://127.0.0.1:11434/v1"
    ], {
      env: {},
      fetch: async (_url, init) => {
        authHeader = String(new Headers(init?.headers).get("authorization") ?? "");
        return chatResponse("local compatible provider ready");
      }
    });

    await provider.generate(modelRequest("use local model"));
    expect(authHeader).toBe("");
  });

  // Live 10-13: `--max-tokens 256` reached only the Anthropic route. On OpenRouter the worker sent no cap, the
  // vendor reserved the model's 16384, and a key with $0.0x of daily credit answered 402 before any work.
  it("sends --max-tokens as the token limit on an OpenAI-compatible route, keeping a smaller request cap", async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = await codeWorkerProviderFromArgs([
      "--base-url", "https://openrouter.ai/api/v1",
      "--model", "openai/gpt-4o-mini",
      "--api-key-env", "OPENROUTER_API_KEY",
      "--max-tokens", "256"
    ], {
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return chatResponse("capped");
      }
    });
    await provider.generate(modelRequest("no cap on the request"));
    await provider.generate({ ...modelRequest("a smaller cap on the request"), maxOutputTokens: 100 });
    await provider.generate({ ...modelRequest("a larger cap on the request"), maxOutputTokens: 4096 });
    expect(bodies.map((body) => body.max_tokens)).toEqual([256, 100, 256]);
  });

  it("reads the cap from OMEGA_CODE_WORKER_MAX_TOKENS, and sends none without one", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return chatResponse("ok");
    };
    await (await codeWorkerProviderFromArgs(["--base-url", "http://127.0.0.1:11434/v1"], { env: { OMEGA_CODE_WORKER_MAX_TOKENS: "512" }, fetch })).generate(modelRequest("env cap"));
    await (await codeWorkerProviderFromArgs(["--base-url", "http://127.0.0.1:11434/v1"], { env: {}, fetch })).generate(modelRequest("no cap"));
    expect(bodies[0]!.max_tokens).toBe(512);
    expect(bodies[1]).not.toHaveProperty("max_tokens");
  });

  it("sends --max-tokens as max_output_tokens on the OpenAI Responses route", async () => {
    let requestBody: Record<string, unknown> | undefined;
    const provider = await codeWorkerProviderFromArgs(["--model", "gpt-5.5", "--max-tokens", "640"], {
      env: { OPENAI_API_KEY: "sk-openai-test" },
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return responsesJson("Responses capped");
      }
    });
    await provider.generate(modelRequest("use public Responses"));
    expect(requestBody).toMatchObject({ max_output_tokens: 640 });
  });

  it("routes OpenAI OAuth through the account-bound Responses stream", async () => {
    const oauthToken = "oauth-access-secret";
    const oauthAccountId = "acct_terminal_bench";
    const requests: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: string;
    }> = [];
    const baseProvider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra",
      "--reasoning-effort", "xhigh"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: oauthToken,
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: oauthAccountId
      },
      fetch: async (url, init) => {
        requests.push({
          url: String(url),
          method: String(init?.method ?? ""),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? "")
        });
        return responsesStream("OAuth Responses ready");
      }
    });
    const serializedProvider = JSON.stringify(baseProvider);
    const enumeratedProvider = JSON.stringify(Object.entries(baseProvider));
    const inspectedProvider = inspect(baseProvider, { depth: null });
    // The original assertions here required the PLACEHOLDER to be visible in the provider's
    // serialized state, because the credential slot was an enumerable own property and the
    // placeholder's job was to occupy it. Invariant I4 removed that slot from the enumerable
    // surface entirely (`withHiddenSecretFields`), so the expectation is now STRICTLY STRONGER:
    // nothing credential-shaped is serialized at all — not the token, and not the placeholder —
    // while the placeholder is still what the class holds, so real OAuth material can never take
    // that slot even if the hiding regressed.
    expect(serializedProvider).not.toContain("omega-managed-oauth");
    expect(enumeratedProvider).not.toContain("omega-managed-oauth");
    expect(
      (baseProvider as unknown as { options: { apiKey?: string } }).options.apiKey
    ).toBe("omega-managed-oauth");
    for (const credential of [oauthToken, oauthAccountId]) {
      expect(serializedProvider).not.toContain(credential);
      expect(enumeratedProvider).not.toContain(credential);
      expect(inspectedProvider).not.toContain(credential);
    }
    // The D2 fix, asserted on the wire-shaping side: this construction site now derives
    // `supportsTemperature: false` instead of omitting it, which is what failed every code-worker
    // document deliverable on 2026-07-24.
    expect(
      (baseProvider as unknown as { options: { supportsTemperature?: boolean } }).options
        .supportsTemperature
    ).toBe(false);
    const response = await baseProvider.generate(modelRequest("use the Responses API"));

    expect(response.content).toBe("OAuth Responses ready");
    expect(requests).toHaveLength(1);
    expect(requests.map((request) => ({
      url: request.url,
      method: request.method,
      headers: redactedOAuthHeaders(request.headers, oauthToken, oauthAccountId)
    }))).toEqual(Array.from({ length: 1 }, () => ({
      url: "https://chatgpt.com/backend-api/codex/responses",
      method: "POST",
      headers: {
        authorization: "Bearer [REDACTED]",
        "chatgpt-account-id": "[REDACTED]",
        originator: "codex_cli_rs",
        "openai-beta": "responses=experimental",
        accept: "text/event-stream",
        "idempotency-key": null
      }
    })));
    const requestBody = JSON.parse(requests[0]?.body ?? "{}") as Record<string, unknown>;
    expect(requestBody).toMatchObject({
      model: "gpt-5.6-terra",
      store: false,
      stream: true,
      reasoning: { effort: "xhigh" }
    });
    expect(requestBody).not.toHaveProperty("max_output_tokens");
    // Sensitive OAuth values must remain confined to their dedicated headers.
    expect(requests.every(({ url, body }) =>
      !url.includes(oauthToken) &&
      !url.includes(oauthAccountId) &&
      !body.includes(oauthToken) &&
      !body.includes(oauthAccountId)
    )).toBe(true);
  });

  it("does not let the outer model retry replay an ambiguous generic OAuth POST", async () => {
    const rawFailure = new TypeError("fetch failed");
    let calls = 0;
    const baseProvider = await codeWorkerProviderFromArgs([
      "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "oauth-ambiguous-secret",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_ambiguous"
      },
      fetch: async () => {
        calls += 1;
        throw rawFailure;
      }
    });
    const retryAttempts: number[] = [];
    const provider = createRetryingModelProvider(baseProvider, {
      maxRetries: 5,
      baseDelayMs: 0,
      sleep: async () => undefined,
      onRetry: ({ attempt }) => retryAttempts.push(attempt)
    });

    const failure = await rejectionOf(provider.generate(modelRequest("send exactly once")));

    expect(calls).toBe(1);
    expect(retryAttempts).toEqual([]);
    expect(failure).toMatchObject({
      code: "CODEX_TRANSPORT_REQUEST_FAILED",
      phase: "request",
      attempts: 1,
      replaySafe: false,
      retryable: false,
      cause: rawFailure
    });
  });

  it("refreshes OpenAI OAuth on 401, rotates securely, and keeps credentials out of provider state", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-"));
    const store = new OmegaConnectStore({ dir: home, env: {} });
    const oldAccess = "openai-expired-access";
    const oldRefresh = "openai-old-refresh";
    const freshAccess = "openai-fresh-access";
    const freshRefresh = "openai-rotated-refresh";
    const accountId = "acct_refresh_bound";
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret(oldAccess, "openai-oauth"),
      refreshToken: new RedactedSecret(oldRefresh, "openai-refresh"),
      source: "login",
      meta: { chatgptAccountId: accountId, subscriptionType: "plus" }
    });
    try {
      const responseAuth: string[] = [];
      let refreshCalls = 0;
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_CODE_WORKER_OAUTH_TOKEN: oldAccess,
          OMEGA_CODE_WORKER_OAUTH_REFRESH: oldRefresh,
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: accountId
        },
        connectStore: store,
        fetch: async (url, init) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            refreshCalls += 1;
            const body = new URLSearchParams(String(init?.body));
            expect(body.get("refresh_token")).toBe(oldRefresh);
            expect(body.get("client_id")).toBe("app_EMoamEEZ73f0CkXaXp7hrann");
            return Response.json({
              access_token: freshAccess,
              refresh_token: freshRefresh,
              expires_in: 3600
            });
          }
          const headers = new Headers(init?.headers);
          responseAuth.push(headers.get("authorization") ?? "");
          expect(headers.get("chatgpt-account-id")).toBe(accountId);
          return responseAuth.length === 1
            ? Response.json({ error: "expired" }, { status: 401 })
            : responsesStream("OAuth refresh ready");
        }
      });

      await expect(provider.generate(modelRequest("refresh once"))).resolves.toMatchObject({
        content: "OAuth refresh ready"
      });
      expect(refreshCalls).toBe(1);
      expect(responseAuth).toEqual([`Bearer ${oldAccess}`, `Bearer ${freshAccess}`]);
      const persisted = (await store.load()).credentials.openai;
      expect(persisted?.secret.reveal()).toBe(freshAccess);
      expect(persisted?.refreshToken?.reveal()).toBe(freshRefresh);
      expect(persisted?.meta).toEqual({ chatgptAccountId: accountId, subscriptionType: "plus" });

      const diagnostics = [JSON.stringify(provider), JSON.stringify(Object.entries(provider)), inspect(provider)].join("\n");
      for (const credential of [oldAccess, oldRefresh, freshAccess, freshRefresh, accountId]) {
        expect(diagnostics).not.toContain(credential);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("aborts a stalled code-worker OpenAI OAuth refresh with the caller signal", async () => {
    const controller = new AbortController();
    const reason = new DOMException("caller stopped worker refresh", "AbortError");
    let responsesCalls = 0;
    let refreshCalls = 0;
    let refreshSignal: AbortSignal | undefined;
    let markRefreshStarted: () => void = () => {};
    const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "worker-expired-access",
        OMEGA_CODE_WORKER_OAUTH_REFRESH: "worker-refresh-token",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_worker_abort"
      },
      fetch: async (url, init) => {
        if (String(url) === "https://auth.openai.com/oauth/token") {
          refreshCalls += 1;
          refreshSignal = init?.signal ?? undefined;
          markRefreshStarted();
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        responsesCalls += 1;
        return Response.json({ error: "expired" }, { status: 401 });
      }
    });

    const generation = provider.generate({
      ...modelRequest("cancel worker refresh"),
      signal: controller.signal
    });
    await refreshStarted;
    controller.abort(reason);

    await expect(generation).rejects.toBe(reason);
    expect(refreshCalls).toBe(1);
    expect(responsesCalls).toBe(1);
    expect(refreshSignal?.aborted).toBe(true);
  });

  it("does not let a code-worker refresh overwrite a newer Connect login", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-stale-"));
    const store = new OmegaConnectStore({ dir: home, env: {} });
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("worker-old-access", "openai-oauth"),
      refreshToken: new RedactedSecret("worker-old-refresh", "openai-refresh"),
      meta: { chatgptAccountId: "acct_worker" }
    });
    let responseCalls = 0;
    try {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_CODE_WORKER_OAUTH_TOKEN: "worker-old-access",
          OMEGA_CODE_WORKER_OAUTH_REFRESH: "worker-old-refresh",
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_worker"
        },
        connectStore: store,
        fetch: async (url) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            await store.setCredential({
              vendor: "openai",
              authMode: "oauth",
              secret: new RedactedSecret("worker-new-login-access", "openai-oauth"),
              refreshToken: new RedactedSecret("worker-new-login-refresh", "openai-refresh"),
              meta: { chatgptAccountId: "acct_new_login" }
            });
            return Response.json({ access_token: "worker-refreshed-access", refresh_token: "worker-refreshed-refresh" });
          }
          responseCalls += 1;
          return responseCalls === 1 ? Response.json({ error: "expired" }, { status: 401 }) : responsesStream("stale write avoided");
        }
      });
      await expect(provider.generate(modelRequest("do not clobber login"))).resolves.toMatchObject({ content: "stale write avoided" });
      const persisted = (await store.load()).credentials.openai;
      expect(persisted?.secret.reveal()).toBe("worker-new-login-access");
      expect(persisted?.refreshToken?.reveal()).toBe("worker-new-login-refresh");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent OpenAI 401s behind one refresh and retries both with the rotation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-concurrent-"));
    let oldRequests = 0;
    let markOldRequestsReady: () => void = () => {};
    const oldRequestsReady = new Promise<void>((resolve) => { markOldRequestsReady = resolve; });
    let releaseRefresh: () => void = () => {};
    const refreshReleased = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshCalls = 0;
    const authHeaders: string[] = [];
    try {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_HOME: home,
          OMEGA_CODE_WORKER_OAUTH_TOKEN: "concurrent-old-access",
          OMEGA_CODE_WORKER_OAUTH_REFRESH: "concurrent-old-refresh",
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_concurrent"
        },
        fetch: async (url, init) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            refreshCalls += 1;
            await refreshReleased;
            return Response.json({
              access_token: "concurrent-fresh-access",
              refresh_token: "concurrent-fresh-refresh"
            });
          }
          const authorization = new Headers(init?.headers).get("authorization") ?? "";
          authHeaders.push(authorization);
          if (authorization === "Bearer concurrent-old-access") {
            oldRequests += 1;
            if (oldRequests === 2) markOldRequestsReady();
            await oldRequestsReady;
            return Response.json({ error: "expired" }, { status: 401 });
          }
          return responsesStream("concurrent refresh ready");
        }
      });

      const first = provider.generate(modelRequest("first concurrent request"));
      const second = provider.generate(modelRequest("second concurrent request"));
      await oldRequestsReady;
      await Promise.resolve();
      releaseRefresh();

      await expect(Promise.all([first, second])).resolves.toEqual([
        expect.objectContaining({ content: "concurrent refresh ready" }),
        expect.objectContaining({ content: "concurrent refresh ready" })
      ]);
      expect(refreshCalls).toBe(1);
      expect(authHeaders.filter((header) => header === "Bearer concurrent-old-access")).toHaveLength(2);
      expect(authHeaders.filter((header) => header === "Bearer concurrent-fresh-access")).toHaveLength(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("lets a later code-worker refresh waiter abort without waiting for the initiating request", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-waiter-abort-"));
    let markRefreshStarted: () => void = () => {};
    const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
    let releaseRefresh: () => void = () => {};
    const refreshReleased = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let oldRequests = 0;
    let markSecondOldRequest: () => void = () => {};
    const secondOldRequest = new Promise<void>((resolve) => { markSecondOldRequest = resolve; });
    try {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_HOME: home,
          OMEGA_CODE_WORKER_OAUTH_TOKEN: "waiter-old-access",
          OMEGA_CODE_WORKER_OAUTH_REFRESH: "waiter-old-refresh",
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_waiter_abort"
        },
        fetch: async (url, init) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            markRefreshStarted();
            await refreshReleased;
            return Response.json({ access_token: "waiter-fresh-access", refresh_token: "waiter-fresh-refresh" });
          }
          const authorization = new Headers(init?.headers).get("authorization");
          if (authorization === "Bearer waiter-old-access") {
            oldRequests += 1;
            if (oldRequests === 2) markSecondOldRequest();
            return Response.json({ error: "expired" }, { status: 401 });
          }
          return responsesStream("waiter refresh ready");
        }
      });

      const first = provider.generate(modelRequest("first waiter request"));
      await refreshStarted;
      const controller = new AbortController();
      const reason = new DOMException("second worker caller stopped", "AbortError");
      let secondFailure: unknown;
      const second = provider.generate({
        ...modelRequest("second waiter request"),
        signal: controller.signal
      }).catch((error: unknown) => {
        secondFailure = error;
        return undefined;
      });
      await secondOldRequest;
      await Promise.resolve();
      controller.abort(reason);

      await vi.waitFor(() => expect(secondFailure).toBe(reason), { timeout: 1_000 });
      releaseRefresh();
      await expect(first).resolves.toMatchObject({ content: "waiter refresh ready" });
      await second;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps a shared code-worker refresh alive when its initiating caller aborts", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-initiator-abort-"));
    let markRefreshStarted: () => void = () => {};
    const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
    let releaseRefresh: () => void = () => {};
    const refreshReleased = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let oldRequests = 0;
    let markSecondOldRequest: () => void = () => {};
    const secondOldRequest = new Promise<void>((resolve) => { markSecondOldRequest = resolve; });
    let refreshSignal: AbortSignal | undefined;
    try {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_HOME: home,
          OMEGA_CODE_WORKER_OAUTH_TOKEN: "initiator-old-access",
          OMEGA_CODE_WORKER_OAUTH_REFRESH: "initiator-old-refresh",
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_initiator_abort"
        },
        fetch: async (url, init) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            refreshSignal = init?.signal ?? undefined;
            markRefreshStarted();
            await refreshReleased;
            return Response.json({ access_token: "initiator-fresh-access", refresh_token: "initiator-fresh-refresh" });
          }
          const authorization = new Headers(init?.headers).get("authorization");
          if (authorization === "Bearer initiator-old-access") {
            oldRequests += 1;
            if (oldRequests === 2) markSecondOldRequest();
            return Response.json({ error: "expired" }, { status: 401 });
          }
          return responsesStream("initiator refresh ready");
        }
      });

      const controller = new AbortController();
      const reason = new DOMException("initiating worker caller stopped", "AbortError");
      const first = provider.generate({
        ...modelRequest("initiating worker request"),
        signal: controller.signal
      });
      const firstRejection = expect(first).rejects.toBe(reason);
      await refreshStarted;
      const second = provider.generate(modelRequest("joined worker request"));
      await secondOldRequest;
      await Promise.resolve();
      controller.abort(reason);

      await firstRejection;
      expect(refreshSignal?.aborted).toBe(false);
      releaseRefresh();
      await expect(second).resolves.toMatchObject({ content: "initiator refresh ready" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects an OpenAI refresh rotation bound to a different account", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "omega-code-worker-oauth-mismatch-"));
    let responsesCalls = 0;
    const mismatchedIdToken = `x.${Buffer.from(JSON.stringify({
      chatgpt_account_id: "acct_other"
    })).toString("base64url")}.x`;
    try {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra"
      ], {
        env: {
          OMEGA_CODE_WORKER_OAUTH_TOKEN: "bound-old-access",
          OMEGA_CODE_WORKER_OAUTH_REFRESH: "bound-old-refresh",
          OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_expected",
          OMEGA_HOME: home
        },
        fetch: async (url) => {
          if (String(url) === "https://auth.openai.com/oauth/token") {
            return Response.json({ access_token: "wrong-account-access", id_token: mismatchedIdToken });
          }
          responsesCalls += 1;
          return Response.json({ error: "expired" }, { status: 401 });
        }
      });

      await expect(provider.generate(modelRequest("keep account binding"))).rejects.toThrow(/401/);
      expect(responsesCalls).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("switches a pre-header invalid HTTP/2 session directly to the injected HTTP/1 fetch", async () => {
    const transports: Array<"pooled" | "http1"> = [];
    const invalidSession = Object.assign(new Error("The session has been destroyed"), {
      code: "ERR_HTTP2_INVALID_SESSION"
    });
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "oauth-pre-header-secret",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_pre_header_recovery"
      },
      fetch: async () => {
        transports.push("pooled");
        throw new TypeError("fetch failed", { cause: invalidSession });
      },
      http1Fetch: async () => {
        transports.push("http1");
        return responsesStream("OAuth pre-header recovery ready");
      }
    });

    const response = await provider.generate(modelRequest("recover before response headers"));

    expect(response.content).toBe("OAuth pre-header recovery ready");
    expect(transports).toEqual(["pooled", "http1"]);
  });

  it("starts Codex OAuth on HTTP/1 when the manifest-bound transport mode is enabled", async () => {
    const transports: Array<"pooled" | "http1"> = [];
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "oauth-forced-http1-secret",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_forced_http1",
        OMEGA_CODEX_FORCE_HTTP1: "1"
      },
      fetch: async () => {
        transports.push("pooled");
        return responsesStream("pooled transport must not run");
      },
      http1Fetch: async () => {
        transports.push("http1");
        return responsesStream("OAuth forced HTTP/1 ready");
      }
    });

    const response = await provider.generate(modelRequest("start with a fresh connection"));

    expect(response.content).toBe("OAuth forced HTTP/1 ready");
    expect(transports).toEqual(["http1"]);
  });

  it("does not enter the HTTP/1 fallback when the request is aborted as the pooled fetch fails", async () => {
    const controller = new AbortController();
    const abortReason = new DOMException("caller cancelled recovery", "AbortError");
    const invalidSession = Object.assign(new Error("The session has been destroyed"), {
      code: "ERR_HTTP2_INVALID_SESSION"
    });
    let pooledCalls = 0;
    let http1Calls = 0;
    let markPooledStarted: () => void = () => {};
    const pooledStarted = new Promise<void>((resolve) => {
      markPooledStarted = resolve;
    });
    let releasePooledFailure: () => void = () => {};
    const pooledFailureReleased = new Promise<void>((resolve) => {
      releasePooledFailure = resolve;
    });
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: "oauth-abort-secret",
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_abort_recovery"
      },
      fetch: async () => {
        pooledCalls += 1;
        markPooledStarted();
        await pooledFailureReleased;
        throw new TypeError("fetch failed", { cause: invalidSession });
      },
      http1Fetch: async () => {
        http1Calls += 1;
        return responsesStream("must not be used");
      }
    });
    const generation = provider.generate({
      ...modelRequest("abort before HTTP/1 recovery"),
      signal: controller.signal
    });

    await pooledStarted;
    controller.abort(abortReason);
    releasePooledFailure();

    await expect(generation).rejects.toBe(abortReason);
    expect(pooledCalls).toBe(1);
    expect(http1Calls).toBe(0);
  });

  it("uses fresh HTTP/1 for a later call after a post-header invalid-session failure", async () => {
    const oauthToken = "oauth-http2-secret";
    const oauthAccountId = "acct_http2_recovery";
    const requests: Array<{
      transport: "pooled" | "http1";
      url: string;
      headers: Headers;
      body: string;
    }> = [];
    const captureRequest = (
      transport: "pooled" | "http1",
      url: RequestInfo | URL,
      init: RequestInit | undefined
    ) => {
      requests.push({
        transport,
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? "")
      });
    };
    const invalidSession = Object.assign(new Error("The session has been destroyed"), {
      code: "ERR_HTTP2_INVALID_SESSION"
    });
    const baseProvider = await codeWorkerProviderFromArgs([
      "--provider", "openai",
      "--auth-mode", "oauth",
      "--model", "gpt-5.6-terra"
    ], {
      env: {
        OMEGA_CODE_WORKER_OAUTH_TOKEN: oauthToken,
        OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: oauthAccountId
      },
      fetch: async (url, init) => {
        captureRequest("pooled", url, init);
        return responsesFailingStream("fetch failed while reading response body", invalidSession);
      },
      http1Fetch: async (url, init) => {
        captureRequest("http1", url, init);
        return responsesStream("OAuth HTTP/1 recovery ready");
      }
    });
    const outerRetryAttempts: number[] = [];
    const provider = createRetryingModelProvider(baseProvider, {
      maxRetries: 3,
      baseDelayMs: 0,
      sleep: async () => undefined,
      onRetry: ({ attempt }) => outerRetryAttempts.push(attempt)
    });

    await expect(provider.generate(modelRequest("recover the Responses stream"))).rejects.toMatchObject({
      code: "MODEL_STREAM_INTERRUPTED",
      transportCut: true,
      cause: {
        code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
        phase: "stream",
        replaySafe: false,
        retryable: false,
        causeCode: "ERR_HTTP2_INVALID_SESSION"
      }
    });
    expect(requests.map(({ transport }) => transport)).toEqual(["pooled"]);
    expect(outerRetryAttempts).toEqual([]);

    const response = await provider.generate(modelRequest("recover with a later request"));

    expect(response.content).toBe("OAuth HTTP/1 recovery ready");
    expect(requests.map(({ transport }) => transport)).toEqual(["pooled", "http1"]);
    expect(requests.filter(({ transport }) => transport === "pooled")).toHaveLength(1);
    expect(requests.map(({ url }) => url)).toEqual(Array.from(
      { length: 2 },
      () => "https://chatgpt.com/backend-api/codex/responses"
    ));
    expect(requests.map(({ headers }) => redactedOAuthHeaders(headers, oauthToken, oauthAccountId))).toEqual(
      Array.from({ length: 2 }, () => ({
        authorization: "Bearer [REDACTED]",
        "chatgpt-account-id": "[REDACTED]",
        originator: "codex_cli_rs",
        "openai-beta": "responses=experimental",
        accept: "text/event-stream",
        "idempotency-key": null
      }))
    );
    expect(requests[0]?.body).not.toBe(requests[1]?.body);
    expect(requests.every(({ url, body }) =>
      !url.includes(oauthToken) &&
      !url.includes(oauthAccountId) &&
      !body.includes(oauthToken) &&
      !body.includes(oauthAccountId)
    )).toBe(true);
  });

  it("fails closed when OpenAI OAuth has no token or ChatGPT account binding", async () => {
    await expect(codeWorkerProviderFromArgs(["--auth-mode", "oauth"], {
      env: { OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "acct_terminal_bench" }
    })).rejects.toThrow("OpenAI OAuth mode requires OMEGA_CODE_WORKER_OAUTH_TOKEN.");

    await expect(codeWorkerProviderFromArgs(["--auth-mode", "oauth"], {
      env: { OMEGA_CODE_WORKER_OAUTH_TOKEN: "oauth-access-secret" }
    })).rejects.toThrow("OpenAI OAuth mode requires OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID.");
  });

  it("routes direct gpt-5.5 API-key runs to public Responses instead of chat-completions", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> | undefined;
    const provider = await codeWorkerProviderFromArgs([
      "--model", "gpt-5.5",
      "--reasoning-effort", "high"
    ], {
      env: { OPENAI_API_KEY: "sk-openai-test" },
      fetch: async (url, init) => {
        requestUrl = String(url);
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return responsesJson("API-key Responses ready");
      }
    });

    const response = await provider.generate(modelRequest("use public Responses"));

    expect(response.content).toBe("API-key Responses ready");
    expect(requestUrl).toBe("https://api.openai.com/v1/responses");
    expect(requestBody).toMatchObject({ model: "gpt-5.5", reasoning: { effort: "high" } });
    expect(requestBody).not.toHaveProperty("store");
    expect(requestBody).not.toHaveProperty("max_output_tokens");
  });

  it("preserves original detail only on the public OpenAI Responses route", async () => {
    const details: unknown[] = [];
    for (const [baseUrl, expected] of [
      ["https://api.openai.com/v1", "original"],
      ["https://responses-compatible.example/v1", "auto"]
    ] as const) {
      const provider = await codeWorkerProviderFromArgs([
        "--provider", "openai-responses",
        "--model", "gpt-5.4",
        "--base-url", baseUrl,
        "--responses-api"
      ], {
        env: { OPENAI_API_KEY: "sk-openai-test" },
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as {
            input: Array<{ content?: Array<{ detail?: string }> }>;
          };
          details.push(body.input[0]?.content?.[0]?.detail);
          return responsesJson("image ready");
        }
      });
      await provider.generate({
        agent: {
          id: "image-agent",
          name: "Image Agent",
          model: "gpt-5.4",
          instructions: "Inspect the image."
        },
        messages: [{
          role: "user",
          content: [{ type: "image", data: "AA==", mimeType: "image/png", imageDetail: "original" }]
        }],
        tools: [],
        modalities: ["text", "image"]
      });
      expect(details.at(-1)).toBe(expected);
    }
  });

  it("builds a NATIVE anthropic provider that calls /v1/messages with x-api-key (Terminal-Bench on an Anthropic key)", async () => {
    let requestUrl = "";
    let apiKeyHeader = "";
    let requestBody: any;
    const provider = await codeWorkerProviderFromArgs([
      "--provider",
      "anthropic",
      "--provider-id",
      "omega-tb",
      "--model",
      "claude-sonnet-4-6",
      "--api-key-env",
      "TEST_ANTHROPIC_KEY"
    ], {
      env: { TEST_ANTHROPIC_KEY: "sk-ant-secret" },
      fetch: async (url, init) => {
        requestUrl = String(url);
        apiKeyHeader = String(new Headers(init?.headers).get("x-api-key") ?? "");
        requestBody = JSON.parse(String(init?.body));
        return anthropicResponse("anthropic provider ready");
      }
    });

    expect(provider.id).toBe("omega-tb");
    const response = await provider.generate(modelRequest("use claude"));
    expect(requestUrl).toContain("/v1/messages");
    expect(apiKeyHeader).toBe("sk-ant-secret"); // x-api-key, NOT a Bearer header
    expect(requestBody.model).toBe("claude-sonnet-4-6");
    expect(response.content).toBe("anthropic provider ready");
  });

  it("refuses Anthropic OAuth before any request: Omega sends no Claude subscription token", async () => {
    let requests = 0;
    await expect(codeWorkerProviderFromArgs([
      "--provider", "anthropic",
      "--auth-mode", "oauth",
      "--model", "claude-sonnet-4-6"
    ], {
      env: { OMEGA_CODE_WORKER_OAUTH_TOKEN: "claude-oauth-access" },
      fetch: async () => {
        requests += 1;
        return anthropicResponse("unexpected");
      }
    })).rejects.toThrow(/--provider claude-code/);
    expect(requests).toBe(0);
  });

  it("sends --anthropic-beta on the Anthropic API-key route", async () => {
    let headers: Headers | undefined;
    const provider = await codeWorkerProviderFromArgs([
      "--provider", "anthropic",
      "--model", "claude-sonnet-4-6",
      "--anthropic-beta", "context-1m-2025-08-07"
    ], {
      env: { ANTHROPIC_API_KEY: "sk-ant-secret" },
      fetch: async (_url, init) => {
        headers = new Headers(init?.headers);
        return anthropicResponse("ok");
      }
    });
    await provider.generate(modelRequest("hi"));
    expect(headers?.get("anthropic-beta")).toBe("context-management-2025-06-27,compact-2026-01-12,context-1m-2025-08-07");
    expect(headers?.get("x-api-key")).toBe("sk-ant-secret");
  });

  it("fails closed when the anthropic api key env is unset", async () => {
    await expect(
      codeWorkerProviderFromArgs(["--provider", "anthropic", "--model", "claude-sonnet-4-6"], { env: {} })
    ).rejects.toThrow(/Missing ANTHROPIC_API_KEY/);
  });

  describe("model-call idle limit (long-horizon default 900 s; explicit values win)", () => {
    const routes = [
      ["openai chat completions", ["--provider", "openai", "--model", "gpt-4o-mini"], { OPENAI_API_KEY: "normal-key" }],
      ["anthropic messages", ["--provider", "anthropic", "--model", "claude-sonnet-4-6"], { ANTHROPIC_API_KEY: "normal-key" }],
    ] as const;
    // A fetch that never answers on its own: it ends only when the call's signal aborts, and the request passes no
    // signal of its own, so only the provider's idle limit can end the call. Rejecting on that abort (as the core
    // idle-limit tests' stand-in does) settles the call in the turn the limit fires. A stand-in that ignored its
    // signal would leave the call to the deadline's zero-delay fallback timer, which fake timers place 1 ms past the
    // advanced clock, so the call never settled and every case timed out.
    function silentFetch(): { fetch: typeof fetch; calls: string[]; called: Promise<void> } {
      const calls: string[] = [];
      let markCalled!: () => void;
      const called = new Promise<void>((resolve) => (markCalled = resolve));
      const standIn = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(String(input));
        markCalled();
        const signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          if (signal === undefined) return;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }) as typeof fetch;
      return { fetch: standIn, calls, called };
    }

    async function settleAfter(args: readonly string[], env: Record<string, string>, ms: number) {
      const silent = silentFetch();
      const provider = await codeWorkerProviderFromArgs([...args], { env, fetch: silent.fetch });
      const prevFirstByte = process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
      process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = "0";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let settled = false;
        const outcome = provider.generate(modelRequest("silent vendor")).then(
          () => undefined,
          (error: unknown) => error as Error,
        ).finally(() => { settled = true; });
        // The idle limit is armed before the request is sent; advance only once the request is out.
        // Race the outcome too: a call that rejects before reaching fetch must fail the case, not hang it.
        await Promise.race([silent.called, outcome]);
        await vi.advanceTimersByTimeAsync(ms - 1);
        const pendingBefore = !settled;
        await vi.advanceTimersByTimeAsync(1);
        const error = await outcome;
        // One request: the call is not resent after its idle limit.
        expect(silent.calls).toHaveLength(1);
        return { pendingBefore, error };
      } finally {
        vi.useRealTimers();
        if (prevFirstByte === undefined) delete process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS;
        else process.env.OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS = prevFirstByte;
      }
    }

    for (const [name, args, env] of routes) {
      it(`${name}: with no flag or env, a call silent for 900,000 ms fails then, not before`, async () => {
        const { pendingBefore, error } = await settleAfter(args, env, 900_000);
        expect(pendingBefore).toBe(true);
        expect(error?.name).toBe("TimeoutError");
        expect(error?.message).toContain("900000 ms");
      });

      it(`${name}: an explicit --llm-call-timeout-ms still wins`, async () => {
        const { pendingBefore, error } = await settleAfter([...args, "--llm-call-timeout-ms", "1234"], env, 1_234);
        expect(pendingBefore).toBe(true);
        expect(error?.name).toBe("TimeoutError");
        expect(error?.message).toContain("1234 ms");
      });

      it(`${name}: an explicit OMEGA_CODE_WORKER_LLM_TIMEOUT_MS still wins`, async () => {
        const { pendingBefore, error } = await settleAfter(args, { ...env, OMEGA_CODE_WORKER_LLM_TIMEOUT_MS: "4321" }, 4_321);
        expect(pendingBefore).toBe(true);
        expect(error?.name).toBe("TimeoutError");
        expect(error?.message).toContain("4321 ms");
      });
    }
  });
});

function modelRequest(content: string) {
  return {
    agent: {
      id: "agent:test",
      name: "Test Agent",
      instructions: "Test provider setup.",
      model: "provider"
    },
    messages: [{ role: "user" as const, content }],
    tools: [],
    modalities: ["text" as const]
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject.");
}

function chatResponse(content: string): Response {
  return Response.json({
    choices: [
      {
        message: {
          role: "assistant",
          content
        }
      }
    ]
  });
}

async function withProcessEnv<T>(
  values: Readonly<Record<string, string>>,
  run: () => Promise<T>,
): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    prior.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function anthropicResponse(text: string): Response {
  return Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 5, output_tokens: 3 }
  });
}

function responsesJson(content: string): Response {
  return Response.json({
    id: "resp_test",
    output: [{ type: "message", content: [{ type: "output_text", text: content }] }]
  });
}

function responsesStream(content: string): Response {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress" } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: content },
    { type: "response.completed", response: { id: "resp_test", status: "completed" } }
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" }
  });
}

function responsesFailingStream(message: string, cause?: unknown): Response {
  const encoder = new TextEncoder();
  const streamError = cause === undefined ? new TypeError(message) : new TypeError(message, { cause });
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_test", status: "in_progress" } })}\n\n`
        ));
        return;
      }
      controller.error(streamError);
    }
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function redactedOAuthHeaders(headers: Headers, oauthToken: string, oauthAccountId: string) {
  return {
    authorization: redactedBearerHeader(headers, oauthToken),
    "chatgpt-account-id": headers.get("chatgpt-account-id") === oauthAccountId ? "[REDACTED]" : "[INVALID]",
    originator: headers.get("originator"),
    "openai-beta": headers.get("openai-beta"),
    accept: headers.get("accept"),
    "idempotency-key": headers.get("idempotency-key") === null ? null : "[PRESENT]"
  };
}

function redactedBearerHeader(headers: Headers | undefined, oauthToken: string): string {
  return headers?.get("authorization") === `Bearer ${oauthToken}` ? "Bearer [REDACTED]" : "[INVALID]";
}
