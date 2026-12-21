import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { TuiCrashBoundary } from "../chat/tui/components/TuiCrashBoundary.js";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chatCommand } from "../chat-command.js";
import { ModelProviderHttpError, modelProviderHttpError, type ModelProvider } from "@omega/core";
import {
  buildScrubbedCrashReport,
  classifyTelemetryErrorClass,
  clearTelemetryQueue,
  createTelemetryClient,
  ensureTelemetryInstallId,
  FIRST_RUN_TELEMETRY_NOTICE,
  getTelemetryClient,
  setTelemetryEnabled,
  EVENT_PROPERTY_ALLOWLIST,
  loadTelemetryQueue,
  MAX_TELEMETRY_QUEUE_EVENTS,
  maybeConsumeFirstRunTelemetryNotice,
  resetTelemetryClientForTests,
  resolveTelemetryConfig,
  runTelemetryFlushChild,
  sanitizeCliSubcommand,
  sanitizeTelemetryProperties,
  saveTelemetryQueue,
  scrubCrashText,
  telemetryCommand,
  telemetryHttpStatus,
  type QueuedTelemetryEvent,
} from "./index.js";

const cleanupDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetTelemetryClientForTests();
  setManagedSettingsSystemPathForTests(undefined);
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function cleanEnv(
  omegaHome: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"],
    HOME: omegaHome,
    OMEGA_HOME: path.join(omegaHome, ".omega"),
    OMEGA_POSTHOG_KEY: "test-fixture-public-project-key",
    ...extra,
  };
}

interface CapturedRequest {
  readonly url: string;
  readonly body: { readonly api_key?: string; readonly batch?: readonly QueuedTelemetryEvent[] };
}

async function startCaptureServer(
  options: { readonly delayMs?: number; readonly statusCode?: number } = {},
): Promise<{
  readonly host: string;
  readonly requests: CapturedRequest[];
  readonly close: () => Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        requests.push({ url: req.url ?? "", body: JSON.parse(raw) as CapturedRequest["body"] });
      } catch {
        requests.push({ url: req.url ?? "", body: {} });
      }
      const finish = () => {
        res.statusCode = options.statusCode ?? 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: 1 }));
      };
      if (options.delayMs && options.delayMs > 0) {
        const t = setTimeout(finish, options.delayMs);
        t.unref();
      } else {
        finish();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    host: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("CLI/TUI PostHog telemetry and scrubbed crash reporting", () => {
  it("classifies named Google provider statuses instead of collapsing them into other", () => {
    expect(classifyTelemetryErrorClass('{"status":"RESOURCE_EXHAUSTED"}')).toBe("rate_limit");
    expect(classifyTelemetryErrorClass('{"status":"UNAVAILABLE"}')).toBe("5xx");
    expect(classifyTelemetryErrorClass('{"status":"DEADLINE_EXCEEDED"}')).toBe("5xx");
    expect(classifyTelemetryErrorClass('{"status":"PERMISSION_DENIED"}')).toBe("auth");
    expect(classifyTelemetryErrorClass('{"status":"UNAUTHENTICATED"}')).toBe("auth");
  });

  it("classifies Google's bad or expired API key (HTTP 400 INVALID_ARGUMENT) as auth, and a plain 400 as other", async () => {
    // The body Google's Generative Language API sends for a bad key, built into the error the way the provider does.
    const googleKeyError = (reason: string, text: string) =>
      modelProviderHttpError(
        "gemini-3.8-flash",
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: text,
              status: "INVALID_ARGUMENT",
              details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com" }],
            },
          }),
          { status: 400 },
        ),
      );
    const invalid = await googleKeyError("API_KEY_INVALID", "API key not valid. Please pass a valid API key.");
    const expired = await googleKeyError("API_KEY_EXPIRED", "API key expired. Please renew the API key.");
    expect(telemetryHttpStatus(invalid)).toBe(400);
    expect(classifyTelemetryErrorClass(invalid)).toBe("auth");
    expect(classifyTelemetryErrorClass(expired)).toBe("auth");
    const plain = await modelProviderHttpError(
      "gemini-3.8-flash",
      new Response(
        JSON.stringify({ error: { code: 400, message: "Invalid JSON payload received.", status: "INVALID_ARGUMENT" } }),
        { status: 400 },
      ),
    );
    expect(classifyTelemetryErrorClass(plain)).toBe("other");
  });

  it("classifies a bad key on Google's OpenAI-compatible endpoint (the route Omega uses) as auth", async () => {
    // What generativelanguage.googleapis.com/v1beta/openai answers for a bad key: no API_KEY_INVALID reason.
    const compat = await modelProviderHttpError(
      "gemini-3.5-flash-lite",
      new Response(
        JSON.stringify([
          { error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } },
        ]),
        { status: 400 },
      ),
    );
    expect(telemetryHttpStatus(compat)).toBe(400);
    expect(classifyTelemetryErrorClass(compat)).toBe("auth");
    // With no key at all, Omega sends no Authorization header and the same endpoint answers this 400 instead.
    const noKey = await modelProviderHttpError(
      "gemini-3.5-flash-lite",
      new Response(
        JSON.stringify([
          { error: { code: 400, message: "Missing or invalid Authorization header.", status: "INVALID_ARGUMENT" } },
        ]),
        { status: 400 },
      ),
    );
    expect(classifyTelemetryErrorClass(noKey)).toBe("auth");
  });

  it("reads the provider error's HTTP status for tui_provider_error.http_status, never from the message", () => {
    const retired = new ModelProviderHttpError("Model provider gemini-2.5-flash failed: 404 model no longer available", 404);
    expect(telemetryHttpStatus(retired)).toBe(404);
    expect(telemetryHttpStatus(Object.assign(new Error("gone"), { statusCode: 410 }))).toBe(410);
    expect(telemetryHttpStatus(Object.assign(new Error("bad"), { httpStatus: 400 }))).toBe(400);
    expect(telemetryHttpStatus(new Error("turn failed", { cause: retired }))).toBe(404);
    // No status field: the code in the message text is not trusted.
    expect(telemetryHttpStatus(new Error("Model provider x failed: 404 not found"))).toBeUndefined();
    expect(telemetryHttpStatus("failed: 503")).toBeUndefined();
    expect(telemetryHttpStatus(undefined)).toBeUndefined();
    // A DOMException-style legacy numeric code or an out-of-range value is not an HTTP status.
    expect(telemetryHttpStatus(Object.assign(new Error("aborted"), { status: 20 }))).toBeUndefined();
    expect(telemetryHttpStatus(Object.assign(new Error("odd"), { status: 404.5 }))).toBeUndefined();
    // The error object (not its message string) is classified, so a status-only 429 is a rate limit.
    expect(classifyTelemetryErrorClass(new ModelProviderHttpError("Model provider x failed", 429))).toBe("rate_limit");
    expect(
      sanitizeTelemetryProperties("tui_provider_error", {
        provider: "google",
        model: "gemini-2.5-flash",
        error_class: classifyTelemetryErrorClass(retired),
        http_status: telemetryHttpStatus(retired),
        surface: "tui",
      }),
    ).toMatchObject({ provider: "google", error_class: "other", http_status: 404, surface: "tui" });
  });

  it("enforces strict per-event property allow-list so prompts, paths, args, keys, and URLs are never emitted", () => {
    const fakeSecret = ["sk", "ant", "api03", "a".repeat(24)].join("-");
    const sanitized = sanitizeTelemetryProperties("tui_turn_completed", {
      provider: "anthropic",
      model_family: "claude-sonnet",
      duration_ms: 420,
      input_tokens: 1200,
      output_tokens: 350,
      // Disallowed sensitive keys:
      prompt: "Summarize my secret financial report",
      user_input: "cat ~/.ssh/id_rsa",
      file_path: "/Users/alice/private/repo/secrets.env",
      command_args: ["--token", fakeSecret],
      api_key: fakeSecret,
      url: "https://internal.corp.example/v1/chat",
      // Sensitive values stuffed into allowed keys:
      stop_reason: `https://leak.example/token=${fakeSecret}`,
      endpoint_kind: "/Users/alice/workspace",
    });

    expect(sanitized["provider"]).toBe("anthropic");
    expect(sanitized["model_family"]).toBe("claude-sonnet");
    expect(sanitized["duration_ms"]).toBe(420);
    expect(sanitized["input_tokens"]).toBe(1200);
    expect(sanitized["output_tokens"]).toBe(350);

    // Every sensitive key & sensitive value must be dropped.
    expect(sanitized["prompt"]).toBeUndefined();
    expect(sanitized["user_input"]).toBeUndefined();
    expect(sanitized["file_path"]).toBeUndefined();
    expect(sanitized["command_args"]).toBeUndefined();
    expect(sanitized["api_key"]).toBeUndefined();
    expect(sanitized["url"]).toBeUndefined();
    expect(sanitized["stop_reason"]).toBeUndefined();
    expect(sanitized["endpoint_kind"]).toBeUndefined();
    expect(Object.keys(EVENT_PROPERTY_ALLOWLIST)).toEqual(
      expect.arrayContaining([
        "cli_invoked",
        "tui_session_started",
        "tui_session_ended",
        "tui_turn_completed",
        "tui_slash_command",
        "tui_crash",
        "cli_crash",
        "cli_doctor_failed",
      ]),
    );
  });

  it("sends batch events with $process_person_profile: false when enabled, and sends ZERO network requests under every opt-out", async () => {
    const srv = await startCaptureServer();
    try {
      // 1. Default with a key: on without any command, and one capture gives exactly one request.
      const activeDir = await makeTempDir("omega-telem-on-");
      const activeEnv = cleanEnv(activeDir, { OMEGA_POSTHOG_HOST: srv.host });
      const activeClient = createTelemetryClient({
        env: activeEnv,
        allowInTest: true,
        version: "1.0.1",
      });
      expect(activeClient.isEnabled()).toBe(true);
      expect(activeClient.getConfig().reason).toBe("enabled");
      activeClient.capture("cli_invoked", {
        subcommand: "doctor",
        exit_code: 0,
        duration_ms: 42,
        prompt: "MUST NOT APPEAR",
      });
      const flushed = await activeClient.flush({ timeoutMs: 500 });
      activeClient.dispose();
      expect(flushed).toBe(true);
      expect(srv.requests).toHaveLength(1);
      expect(srv.requests[0]!.url).toBe("/batch/");
      const emitted = srv.requests[0]!.body.batch?.[0];
      expect(emitted?.event).toBe("cli_invoked");
      expect(emitted?.properties["$process_person_profile"]).toBe(false);
      expect(emitted?.properties["subcommand"]).toBe("doctor");
      expect(emitted?.properties["prompt"]).toBeUndefined();
      expect(typeof emitted?.distinct_id).toBe("string");
      expect(emitted?.distinct_id.length).toBeGreaterThanOrEqual(32);

      // 2. Every opt-out control must produce ZERO HTTP requests:
      const initialCount = srv.requests.length;

      // (a) OMEGA_TELEMETRY=0
      const envOffDir = await makeTempDir("omega-telem-env-");
      const c1 = createTelemetryClient({
        env: cleanEnv(envOffDir, { OMEGA_POSTHOG_HOST: srv.host, OMEGA_TELEMETRY: "0" }),
        allowInTest: true,
      });
      expect(c1.getConfig().reason).toBe("env_omega_telemetry");
      c1.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c1.flush();
      c1.dispose();

      // (b) DO_NOT_TRACK=1
      const dntDir = await makeTempDir("omega-telem-dnt-");
      const c2 = createTelemetryClient({
        env: cleanEnv(dntDir, { OMEGA_POSTHOG_HOST: srv.host, DO_NOT_TRACK: "1" }),
        allowInTest: true,
      });
      expect(c2.getConfig().reason).toBe("env_do_not_track");
      c2.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c2.flush();
      c2.dispose();

      // (c) CI=1
      const ciDir = await makeTempDir("omega-telem-ci-");
      const c3 = createTelemetryClient({
        env: cleanEnv(ciDir, { OMEGA_POSTHOG_HOST: srv.host, CI: "1" }),
        allowInTest: true,
      });
      expect(c3.getConfig().reason).toBe("ci");
      c3.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c3.flush();
      c3.dispose();

      // (d) Default test environment (without allowInTest)
      const testDir = await makeTempDir("omega-telem-test-");
      const c4 = createTelemetryClient({
        env: cleanEnv(testDir, { OMEGA_POSTHOG_HOST: srv.host, VITEST: "true" }),
      });
      expect(c4.getConfig().reason).toBe("test");
      c4.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c4.flush();
      c4.dispose();

      // (e) `omega telemetry off`
      const cliOffDir = await makeTempDir("omega-telem-clioff-");
      const cliOffEnv = cleanEnv(cliOffDir, { OMEGA_POSTHOG_HOST: srv.host });
      let offOut = "";
      expect(
        await telemetryCommand(["off", "--json"], {
          env: cliOffEnv,
          allowInTest: true,
          stdout: {
            write: (s) => {
              offOut += s;
              return true;
            },
          },
        }),
      ).toBe(0);
      expect(JSON.parse(offOut).enabled).toBe(false);
      const c5 = createTelemetryClient({ env: cliOffEnv, allowInTest: true });
      expect(c5.getConfig().reason).toBe("user_opt_out");
      c5.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c5.flush();
      c5.dispose();

      // (f) Config `telemetry: false`
      const cfgOffDir = await makeTempDir("omega-telem-cfgoff-");
      await mkdir(path.join(cfgOffDir, ".omega"), { recursive: true });
      await writeFile(
        path.join(cfgOffDir, ".omega", "config.json"),
        JSON.stringify({ telemetry: false }),
        "utf8",
      );
      const c6 = createTelemetryClient({
        env: cleanEnv(cfgOffDir, { OMEGA_POSTHOG_HOST: srv.host }),
        allowInTest: true,
      });
      expect(c6.getConfig().reason).toBe("config_opt_out");
      c6.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c6.flush();
      c6.dispose();

      // (g) Managed settings `telemetry.enabled: false`
      const managedDir = await makeTempDir("omega-telem-managed-");
      const managedFile = path.join(managedDir, "managed-settings.json");
      await writeFile(managedFile, JSON.stringify({ telemetry: { enabled: false } }), "utf8");
      setManagedSettingsSystemPathForTests(managedFile);
      const c7 = createTelemetryClient({
        env: cleanEnv(managedDir, { OMEGA_POSTHOG_HOST: srv.host }),
        allowInTest: true,
      });
      expect(c7.getConfig().reason).toBe("managed_policy");
      c7.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      await c7.flush();
      c7.dispose();

      expect(srv.requests).toHaveLength(initialCount);
    } finally {
      await srv.close();
    }
  });

  it("scrubs secrets, home/workspace paths, URLs, and emails from crash stacks and captures TuiCrashBoundary crashes", async () => {
    const srv = await startCaptureServer();
    try {
      const dir = await makeTempDir("omega-telem-crash-");
      const fakeKey = ["sk", "proj", "b".repeat(24)].join("-");
      const fakeBearer = ["Bearer", "c".repeat(32)].join(" ");
      const fakeWs = "/Users/alice/super-secret-client-repo";
      const err = new TypeError(
        `Request failed for alice@acme.example at https://corp.acme.example/api?key=${fakeKey} with ${fakeBearer} reading ${fakeWs}/secrets.env`,
      );
      err.stack = [
        `TypeError: ${err.message}`,
        `    at runTurn (${fakeWs}/packages/cli/src/chat/run.ts:42:11)`,
        `    at loadCreds (/Users/alice/.omega/auth.json:10:5)`,
        `    at main (file:///Users/alice/dev/omega/packages/cli/src/cli-main.ts:100:3)`,
      ].join("\n");

      const scrubbed = scrubCrashText(err.stack, {
        homeDir: "/Users/alice",
        workspaceRoot: fakeWs,
      });
      expect(scrubbed).not.toContain(fakeKey);
      expect(scrubbed).not.toContain("c".repeat(16));
      expect(scrubbed).not.toContain("alice");
      expect(scrubbed).not.toContain("super-secret-client-repo");
      expect(scrubbed).not.toContain("corp.acme.example");
      expect(scrubbed).toContain("<workspace>");
      expect(scrubbed).toContain("<home>");
      expect(scrubbed).toContain("<email>");
      expect(scrubbed).toContain("<url>");
      expect(scrubbed).toContain("[REDACTED_");

      const report1 = buildScrubbedCrashReport(err, {
        homeDir: "/Users/alice",
        workspaceRoot: fakeWs,
      });
      const report2 = buildScrubbedCrashReport(err, {
        homeDir: "/Users/alice",
        workspaceRoot: fakeWs,
      });
      expect(report1.crashFingerprint).toBe(report2.crashFingerprint);
      expect(report1.crashFingerprint).toMatch(/^[0-9a-f]{16}$/u);

      // Force a real React/Ink render crash through TuiCrashBoundary and capture to PostHog
      const env = cleanEnv(dir, { OMEGA_POSTHOG_HOST: srv.host });
      const client = createTelemetryClient({ env, allowInTest: true, workspaceRoot: fakeWs });
      client.capture("tui_session_started", { backend: "echo" });
      const Boom = (): never => {
        throw err;
      };
      let capturedCrash = false;
      const app = render(
        createElement(
          TuiCrashBoundary,
          {
            env,
            onCrash: (_detail, rawError) => {
              capturedCrash = true;
              client.captureCrash(
                "tui_crash",
                rawError ?? err,
                { surface: "tui_render" },
                { homeDir: "/Users/alice", workspaceRoot: fakeWs },
              );
            },
          },
          createElement(Boom),
        ),
      );
      app.unmount();
      expect(capturedCrash).toBe(true);
      await client.flush({ timeoutMs: 500 });
      client.dispose();

      const batch = srv.requests.flatMap((r) => r.body.batch ?? []);
      const crashEvent = batch.find((e) => e.event === "tui_crash");
      expect(crashEvent).toBeDefined();
      expect(crashEvent?.properties["crash_fingerprint"]).toBe(report1.crashFingerprint);
      expect(String(crashEvent?.properties["stack_trace"])).not.toContain(fakeKey);
      expect(String(crashEvent?.properties["error_message"])).not.toContain("alice");
      expect(crashEvent?.properties["breadcrumbs"]).toEqual(
        expect.arrayContaining(["tui_session_started"]),
      );
    } finally {
      await srv.close();
    }
  });

  it("shows the non-blocking first-run notice once (telemetry on by default) and enforces <=500ms non-blocking exit flush with bounded offline queue", async () => {
    const dir = await makeTempDir("omega-telem-queue-");
    const env = cleanEnv(dir);
    const first = maybeConsumeFirstRunTelemetryNotice(env, { allowInTest: true });
    expect(first).toBe(FIRST_RUN_TELEMETRY_NOTICE);
    // It informs and says how to turn it off; it never asks a question.
    expect(first).toContain("omega telemetry off");
    expect(first).toContain("OMEGA_TELEMETRY=0");
    expect(first).toContain("https://docs.futureagi.com/docs/omega/chat/telemetry");
    expect(first).not.toContain("?");
    expect(maybeConsumeFirstRunTelemetryNotice(env, { allowInTest: true })).toBeUndefined();
    // Showing the notice never writes a preference: `enabled` stays absent and telemetry stays on.
    const stateAfterNotice = JSON.parse(
      readFileSync(path.join(dir, ".omega", "telemetry.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(stateAfterNotice["enabled"]).toBeUndefined();
    expect(resolveTelemetryConfig(env, { allowInTest: true }).enabled).toBe(true);

    // Explicit disables stay silent and do not consume the notice, so the first enabled run still shows it.
    const dntDir = await makeTempDir("omega-telem-notice-dnt-");
    expect(
      maybeConsumeFirstRunTelemetryNotice(cleanEnv(dntDir, { DO_NOT_TRACK: "1" }), {
        allowInTest: true,
      }),
    ).toBeUndefined();
    expect(existsSync(path.join(dntDir, ".omega", "telemetry.json"))).toBe(false);
    expect(maybeConsumeFirstRunTelemetryNotice(cleanEnv(dntDir), { allowInTest: true })).toBe(
      FIRST_RUN_TELEMETRY_NOTICE,
    );

    // Test bounded offline queue caps (drops >7d old and caps at MAX_TELEMETRY_QUEUE_EVENTS)
    const now = Date.now();
    const oldEvent: QueuedTelemetryEvent = {
      event: "cli_invoked",
      distinct_id: "id-1",
      timestamp: new Date(now - 9 * 24 * 60 * 60 * 1_000).toISOString(),
      properties: { subcommand: "old", $process_person_profile: false },
    };
    const bulk: QueuedTelemetryEvent[] = [oldEvent];
    for (let i = 0; i < MAX_TELEMETRY_QUEUE_EVENTS + 40; i += 1) {
      bulk.push({
        event: "cli_invoked",
        distinct_id: "id-1",
        timestamp: new Date(now - 1_000).toISOString(),
        properties: { subcommand: `cmd-${i}`, $process_person_profile: false },
      });
    }
    saveTelemetryQueue(bulk, env, now);
    const loaded = loadTelemetryQueue(env, now);
    expect(loaded.length).toBeLessThanOrEqual(MAX_TELEMETRY_QUEUE_EVENTS);
    expect(loaded.some((e) => e.properties["subcommand"] === "old")).toBe(false);
    clearTelemetryQueue(env);

    // Test <=500ms exit flush deadline against stalled server (persists to offline queue instead of hanging!)
    const slowServer = await startCaptureServer({ delayMs: 2_500 });
    try {
      const slowEnv = cleanEnv(dir, { OMEGA_POSTHOG_HOST: slowServer.host });
      const client = createTelemetryClient({ env: slowEnv, allowInTest: true });
      client.capture("cli_invoked", { subcommand: "version", exit_code: 0 });
      const t0 = Date.now();
      const ok = await client.flush({ timeoutMs: 200 });
      const elapsed = Date.now() - t0;
      client.dispose();
      expect(ok).toBe(false);
      expect(elapsed).toBeLessThan(800);
      expect(loadTelemetryQueue(slowEnv).length).toBeGreaterThanOrEqual(1);
    } finally {
      await slowServer.close();
    }

    // Verify `omega telemetry status` and `on` commands
    let statusOut = "";
    expect(
      await telemetryCommand(["status", "--json"], {
        env,
        allowInTest: true,
        stdout: {
          write: (s) => {
            statusOut += s;
            return true;
          },
        },
      }),
    ).toBe(0);
    const parsedStatus = JSON.parse(statusOut);
    expect(parsedStatus.ok).toBe(true);
    expect(parsedStatus.controls.env).toEqual(["OMEGA_TELEMETRY=0", "DO_NOT_TRACK=1"]);
    expect(parsedStatus.enabled).toBe(true);
    expect(parsedStatus.reason).toBe("enabled");
    expect(
      await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } }),
    ).toBe(0);
    expect(resolveTelemetryConfig(env, { allowInTest: true }).enabled).toBe(false);
    expect(
      await telemetryCommand(["on"], { env, allowInTest: true, stdout: { write: () => true } }),
    ).toBe(0);
    expect(resolveTelemetryConfig(env, { allowInTest: true }).enabled).toBe(true);
  });

  it("is on by default: a fresh install needs no command, workspace config cannot force it on, and every off control wins", async () => {
    const dir = await makeTempDir("omega-tel-default-");
    const server = await startCaptureServer();
    try {
      const env = cleanEnv(dir, { OMEGA_POSTHOG_HOST: server.host });
      const omegaHome = path.join(dir, ".omega");

      // Fresh HOME: on, and nothing is written or assigned until something is captured.
      const fresh = resolveTelemetryConfig(env, { allowInTest: true });
      expect(fresh.enabled).toBe(true);
      expect(fresh.reason).toBe("enabled");
      expect(fresh.installId).toBeUndefined();
      expect(existsSync(path.join(omegaHome, "telemetry.json"))).toBe(false);
      // The first enabled capture creates the anonymous install id.
      const client = createTelemetryClient({ env, allowInTest: true, version: "1.0.1" });
      client.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      expect(await client.flush({ timeoutMs: 500 })).toBe(true);
      client.dispose();
      expect(server.requests).toHaveLength(1);
      const installId = resolveTelemetryConfig(env, { allowInTest: true }).installId;
      expect(typeof installId).toBe("string");
      expect(server.requests[0]!.body.batch?.[0]?.distinct_id).toBe(installId);

      // Every disable control wins over the default and over `omega telemetry on`.
      expect(
        await telemetryCommand(["on"], { env, allowInTest: true, stdout: { write: () => true } }),
      ).toBe(0);
      expect(
        resolveTelemetryConfig({ ...env, DO_NOT_TRACK: "1" }, { allowInTest: true }).reason,
      ).toBe("env_do_not_track");
      expect(
        resolveTelemetryConfig({ ...env, OMEGA_TELEMETRY: "0" }, { allowInTest: true }).reason,
      ).toBe("env_omega_telemetry");
      expect(resolveTelemetryConfig({ ...env, CI: "1" }, { allowInTest: true }).reason).toBe("ci");
      expect(
        resolveTelemetryConfig({ ...env, OMEGA_OFFLINE: "1" }, { allowInTest: true }).reason,
      ).toBe("env_offline");
      expect(
        await telemetryCommand(["off"], { env, allowInTest: true, stdout: { write: () => true } }),
      ).toBe(0);
      expect(resolveTelemetryConfig(env, { allowInTest: true }).reason).toBe("user_opt_out");
      // `off` also sets the switch the other Omega surfaces read from the same file.
      expect(
        (
          JSON.parse(readFileSync(path.join(omegaHome, "telemetry.json"), "utf8")) as Record<
            string,
            unknown
          >
        )["telemetry"],
      ).toBe(false);
      // `off` keeps the existing install id; it never creates one.
      expect(resolveTelemetryConfig(env, { allowInTest: true }).installId).toBe(installId);

      // Config files and managed settings can only disable, never turn it back on after an off.
      const workspace = await makeTempDir("omega-tel-default-ws-");
      await mkdir(path.join(workspace, ".omega"), { recursive: true });
      await writeFile(
        path.join(workspace, ".omega", "chat.config.json"),
        JSON.stringify({ telemetry: true, chat: { telemetry: true } }),
        "utf8",
      );
      await writeFile(
        path.join(omegaHome, "config.json"),
        JSON.stringify({ telemetry: true }),
        "utf8",
      );
      const managedFile = path.join(dir, "managed-tel-on.json");
      await writeFile(managedFile, JSON.stringify({ telemetry: { enabled: true } }), "utf8");
      setManagedSettingsSystemPathForTests(managedFile);
      expect(
        resolveTelemetryConfig(
          { ...env, OMEGA_TELEMETRY: "1" },
          { allowInTest: true, workspaceRoot: workspace },
        ).reason,
      ).toBe("user_opt_out");
      setManagedSettingsSystemPathForTests(undefined);

      // An off switch written by another Omega surface (Studio/SDK) is honoured and survives CLI writes.
      const sharedDir = await makeTempDir("omega-tel-shared-");
      const sharedEnv = cleanEnv(sharedDir, { OMEGA_POSTHOG_HOST: server.host });
      await mkdir(path.join(sharedDir, ".omega"), { recursive: true });
      const sharedFile = path.join(sharedDir, ".omega", "telemetry.json");
      await writeFile(sharedFile, JSON.stringify({ telemetry: false }), "utf8");
      expect(resolveTelemetryConfig(sharedEnv, { allowInTest: true }).reason).toBe("user_opt_out");
      maybeConsumeFirstRunTelemetryNotice(sharedEnv, { allowInTest: true });
      expect(
        (JSON.parse(readFileSync(sharedFile, "utf8")) as Record<string, unknown>)["telemetry"],
      ).toBe(false);
      await writeFile(sharedFile, JSON.stringify({ telemetry: true }), "utf8");
      expect(resolveTelemetryConfig(sharedEnv, { allowInTest: true }).reason).toBe("enabled");
      // Turned on from the CLI, then turned off from another surface: the off wins.
      await writeFile(
        sharedFile,
        JSON.stringify({
          enabled: true,
          telemetry: false,
          installId: "00000000-0000-4000-8000-000000000000",
        }),
        "utf8",
      );
      expect(resolveTelemetryConfig(sharedEnv, { allowInTest: true }).reason).toBe("user_opt_out");
      expect(server.requests).toHaveLength(1);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      await server.close();
    }
  });

  it("makes ZERO real TCP/HTTP requests to a loopback PostHog server under every opt-out", async () => {
    const dir = await makeTempDir("omega-tel-net-optout-");
    const server = await startCaptureServer();
    try {
      const commonEnv: NodeJS.ProcessEnv = {
        HOME: dir,
        OMEGA_HOME: path.join(dir, ".omega"),
        OMEGA_POSTHOG_HOST: server.host,
        // A key is set and nothing else, so telemetry would be on: each case proves its off control wins.
        OMEGA_POSTHOG_KEY: "test_posthog_key_loopback_001",
      };
      const optOuts: Array<{ label: string; env: NodeJS.ProcessEnv; setup?: () => Promise<void> }> =
        [
          { label: "OMEGA_TELEMETRY=0", env: { ...commonEnv, OMEGA_TELEMETRY: "0" } },
          { label: "DO_NOT_TRACK=1", env: { ...commonEnv, DO_NOT_TRACK: "1" } },
          { label: "CI=1", env: { ...commonEnv, CI: "1" } },
          { label: "OMEGA_OFFLINE=1", env: { ...commonEnv, OMEGA_OFFLINE: "1" } },
          {
            label: "omega telemetry off",
            env: { ...commonEnv, OMEGA_HOME: path.join(dir, ".omega-off") },
            setup: async () => {
              setTelemetryEnabled(false, {
                ...commonEnv,
                OMEGA_HOME: path.join(dir, ".omega-off"),
              });
            },
          },
          {
            label: "config.json telemetry:false",
            env: { ...commonEnv, OMEGA_HOME: path.join(dir, ".omega-cfg") },
            setup: async () => {
              await mkdir(path.join(dir, ".omega-cfg"), { recursive: true });
              await writeFile(
                path.join(dir, ".omega-cfg", "config.json"),
                JSON.stringify({ telemetry: false }),
                "utf8",
              );
            },
          },
          {
            label: "managed telemetry.enabled:false",
            env: { ...commonEnv, OMEGA_HOME: path.join(dir, ".omega-managed") },
            setup: async () => {
              const mp = path.join(dir, "managed-tel-off.json");
              await writeFile(mp, JSON.stringify({ telemetry: { enabled: false } }), "utf8");
              setManagedSettingsSystemPathForTests(mp);
            },
          },
        ];

      for (const tc of optOuts) {
        setManagedSettingsSystemPathForTests(undefined);
        if (tc.setup) await tc.setup();
        const client = createTelemetryClient({ env: tc.env, allowInTest: true, version: "1.0.1" });
        expect(client.isEnabled(), tc.label).toBe(false);
        client.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
        client.captureCrash("cli_crash", new Error("boom"), { subcommand: "chat" });
        await client.flush({ timeoutMs: 200 });
        client.dispose();
      }
      expect(server.requests).toHaveLength(0);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      await server.close();
    }
  });

  it("with no ingest key (a source build) sends nothing, writes nothing, and shows no notice", async () => {
    const dir = await makeTempDir("omega-tel-nokey-");
    const server = await startCaptureServer();
    try {
      const env = cleanEnv(dir, { OMEGA_POSTHOG_HOST: server.host, OMEGA_POSTHOG_KEY: "" });
      expect(resolveTelemetryConfig(env, { allowInTest: true }).apiKey).toBe("");
      expect(maybeConsumeFirstRunTelemetryNotice(env, { allowInTest: true })).toBeUndefined();
      const client = createTelemetryClient({ env, allowInTest: true, version: "1.0.1" });
      client.capture("cli_invoked", { subcommand: "chat", exit_code: 0 });
      client.captureCrash("cli_crash", new Error("boom"), { subcommand: "chat" });
      await client.flush({ timeoutMs: 200 });
      client.dispose();
      expect(server.requests).toHaveLength(0);
      expect(existsSync(path.join(dir, ".omega", "telemetry.json"))).toBe(false);
      expect(existsSync(path.join(dir, ".omega", "telemetry-queue.json"))).toBe(false);

      // `omega telemetry status` says OFF, in text and JSON, rather than claiming ON.
      let text = "";
      expect(
        await telemetryCommand(["status"], {
          env,
          allowInTest: true,
          stdout: {
            write: (s) => {
              text += s;
              return true;
            },
          },
        }),
      ).toBe(0);
      expect(text).toContain("Telemetry: OFF (no ingest key in this build, so nothing is sent)");
      let json = "";
      expect(
        await telemetryCommand(["status", "--json"], {
          env,
          allowInTest: true,
          stdout: {
            write: (s) => {
              json += s;
              return true;
            },
          },
        }),
      ).toBe(0);
      const status = JSON.parse(json);
      expect(status.enabled).toBe(false);
      expect(status.reason).toBe("no_ingest_key");
      // A runtime key turns the same install back to ON.
      json = "";
      const keyed = { ...env, OMEGA_POSTHOG_KEY: "test-fixture-public-project-key" };
      expect(
        await telemetryCommand(["status", "--json"], {
          env: keyed,
          allowInTest: true,
          stdout: {
            write: (s) => {
              json += s;
              return true;
            },
          },
        }),
      ).toBe(0);
      expect(JSON.parse(json)).toMatchObject({ enabled: true, reason: "enabled" });
    } finally {
      await server.close();
    }
  });

  it("emits real session, turn, slash, mode, and session-end events with allow-listed properties only, and sanitizes unknown subcommands", async () => {
    expect(sanitizeCliSubcommand("chat")).toBe("chat");
    expect(sanitizeCliSubcommand("my-private-secret-file.txt")).toBe("unknown");

    // Verify build-time PostHog key injection is wired in packages/cli/scripts/bundle.mjs
    const bundleScript = readFileSync(path.resolve(process.cwd(), "scripts/bundle.mjs"), "utf8");
    expect(bundleScript).toContain("__OMEGA_BUILD_POSTHOG_KEY__");
    expect(bundleScript).toContain("OMEGA_POSTHOG_KEY");

    const dir = await makeTempDir("omega-tel-chat-e2e-");
    const server = await startCaptureServer();
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: dir,
        OMEGA_HOME: path.join(dir, ".omega"),
        OMEGA_POSTHOG_HOST: server.host,
        OMEGA_POSTHOG_KEY: "test_posthog_key_chat_e2e_001",
        CI: "",
        GITHUB_ACTIONS: "",
        DO_NOT_TRACK: "",
      };
      // Seed singleton client with allowInTest=true so chatCommand uses it against the real loopback HTTP server
      resetTelemetryClientForTests();
      getTelemetryClient({
        env,
        workspaceRoot: dir,
        allowInTest: true,
        version: "1.0.1",
        // The exit hands the events to the flusher; run it here instead of as a detached process.
        spawnDetachedFlush: async () => (await runTelemetryFlushChild({ env, allowInTest: true })) > 0,
      });

      const echoProvider: ModelProvider = {
        id: "echo-telemetry",
        supports: ["text"],
        generate: async () => ({
          content: "done",
          usage: { inputTokens: 12, outputTokens: 8 },
        }),
      };
      async function* chatLines() {
        yield "/permission-profile use readonly";
        yield "secret prompt about /home/alice/secrets.txt";
      }
      const exitCode = await chatCommand(["--no-tui", "--lean", "--model", "echo-telemetry"], {
        env,
        workspace: dir,
        stdin: chatLines(),
        provider: echoProvider,
        stdout: { write: () => true },
      });
      expect(exitCode).toBe(0);

      const allEvents = server.requests.flatMap((r) => r.body.batch ?? []);
      const names = allEvents.map((e) => e.event);
      expect(names).toContain("tui_session_started");
      expect(names).toContain("tui_slash_command");
      expect(names).toContain("tui_mode_changed");
      expect(names).toContain("tui_turn_completed");
      expect(names).toContain("tui_session_ended");

      const slashEv = allEvents.find((e) => e.event === "tui_slash_command")!;
      expect(slashEv.properties["command_name"]).toBe("/permission-profile");
      expect(JSON.stringify(allEvents)).not.toContain("secret prompt");
      expect(JSON.stringify(allEvents)).not.toContain("/home/alice");

      const turnEv = allEvents.find((e) => e.event === "tui_turn_completed")!;
      expect(turnEv.properties["model"]).toBe("echo-telemetry");
      expect(turnEv.properties["input_tokens"]).toBe(12);
      expect(turnEv.properties["output_tokens"]).toBe(8);
    } finally {
      await server.close();
    }
  });

  it("persists forced uncaught crash synchronously to disk queue without swallowing Node non-zero crash exit, then delivers scrubbed crash", async () => {
    const dir = await makeTempDir("omega-tel-crash-proc-");
    const server = await startCaptureServer();
    try {
      const env: NodeJS.ProcessEnv = {
        HOME: dir,
        OMEGA_HOME: path.join(dir, ".omega"),
        OMEGA_POSTHOG_HOST: server.host,
        OMEGA_POSTHOG_KEY: "test_posthog_key_crash_001",
        PATH: process.env["PATH"] ?? "",
      };
      const fakeSecret = ["sk", "live", "secret1234567890abcdef"].join("-");
      const clientDistUrl = path.resolve(process.cwd(), "dist/telemetry/index.js");
      const childScript = `
        import { getTelemetryClient } from ${JSON.stringify(clientDistUrl)};
        const client = getTelemetryClient({ env: process.env, allowInTest: true, version: "1.0.1" });
        process.on("uncaughtExceptionMonitor", (err) => {
          client.captureCrash("cli_crash", err, { subcommand: "chat", surface: "cli", signal: "uncaughtException" });
        });
        throw new Error("forced crash in " + process.env.HOME + "/project with key " + ${JSON.stringify(fakeSecret)});
      `;
      const res = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
        env,
        encoding: "utf8",
        timeout: 15_000,
      });
      // Node default crash exit must remain non-zero!
      expect(res.status).not.toBe(0);

      // Scrubbed crash event must be durably on disk even after immediate process termination
      const queued = loadTelemetryQueue(env);
      expect(queued.length).toBeGreaterThanOrEqual(1);
      const crashItem = queued.find((item) => item.event === "cli_crash");
      expect(crashItem).toBeDefined();
      expect(JSON.stringify(crashItem)).not.toContain(fakeSecret);
      expect(JSON.stringify(crashItem)).not.toContain(dir);

      // The next detached flusher delivers the queued crash to the real loopback PostHog server
      expect(await runTelemetryFlushChild({ env, allowInTest: true })).toBeGreaterThanOrEqual(1);
      expect(loadTelemetryQueue(env)).toHaveLength(0);
      const delivered = server.requests.flatMap((r) => r.body.batch ?? []);
      expect(delivered.some((e) => e.event === "cli_crash")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("disables telemetry on OMEGA_TELEMETRY=0, DO_NOT_TRACK=1, and legacy OMEGA_TELEMETRY_DISABLED=1", async () => {
    const dir = await makeTempDir("omega-telemetry-disable-");
    expect(resolveTelemetryConfig(cleanEnv(dir, { OMEGA_TELEMETRY: "0" }), { allowInTest: true })).toMatchObject({
      enabled: false,
      reason: "env_omega_telemetry",
    });
    expect(resolveTelemetryConfig(cleanEnv(dir, { DO_NOT_TRACK: "1" }), { allowInTest: true })).toMatchObject({
      enabled: false,
      reason: "env_do_not_track",
    });
    expect(resolveTelemetryConfig(cleanEnv(dir, { OMEGA_TELEMETRY_DISABLED: "1" }), { allowInTest: true })).toMatchObject({
      enabled: false,
      reason: "env_omega_telemetry",
    });
  });
});
