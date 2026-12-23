import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMON_ENVELOPE_PROPERTIES,
  OSS_TELEMETRY_EVENT_ALLOWLIST,
  buildScrubbedExceptionProperties,
  createOssTelemetryClient,
  getOrCreateOssInstallId,
  readOssTelemetryStatus,
  sanitizeOssTelemetryProperties,
  scrubTelemetryString,
  setOssTelemetryEnabled
} from "./index.js";
import { linuxSocketCensusRefusal } from "../sandbox-linux-mount-confinement.js"; import { linuxClosedFolderRefusal, linuxLostStoreRefusal, LinuxPathUnsettledError } from "../sandbox-linux-hidden-folders.js";

const FIXTURE_KEY = ["phc", "fixtureprojectkey0123456789abcdef"].join("_");
const FAKE_OPENAI_KEY = ["sk", "proj", "fixture0123456789abcdef012345"].join("-");
const FAKE_GH_TOKEN = ["ghp", "fixture0123456789abcdef0123456789abcd"].join("_");
const FAKE_AWS_KEY = ["AKIA", "0123456789ABCDEF"].join("");
const FAKE_JWT = ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "fixtureSig0123456789"].join("");

interface CapturedPostHogRequest {
  readonly url: string;
  readonly body: {
    readonly api_key: string;
    readonly batch: ReadonlyArray<{
      readonly event: string;
      readonly distinct_id: string;
      readonly timestamp: string;
      readonly properties: Record<string, unknown>;
    }>;
  };
}

async function startLoopbackPostHog(delayMs = 0) {
  const requests: CapturedPostHogRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        requests.push({ url: req.url ?? "", body: JSON.parse(raw) });
      } catch {
        /* ignore malformed */
      }
      const finish = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: 1 }));
      };
      if (delayMs > 0) setTimeout(finish, delayMs).unref();
      else finish();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

const tempDirs: string[] = [];
function makeConfigDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-oss-tel-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("@omega/core/oss-telemetry privacy, opt-out, and crash scrubbing", () => {
  it("persists an anonymous random UUIDv4 installId under $OMEGA_HOME and respects toggle", () => {
    const dir = makeConfigDir();
    // Reading status never writes to disk.
    const initial = readOssTelemetryStatus({ configDir: dir, env: {}, apiKey: FIXTURE_KEY, allowInTest: true });
    expect(initial.enabled).toBe(true);
    expect(initial.configured).toBe(true);
    expect(existsSync(path.join(dir, "telemetry.json"))).toBe(false);

    const id1 = getOrCreateOssInstallId({ configDir: dir, env: {} }, true);
    const id2 = getOrCreateOssInstallId({ configDir: dir, env: {} }, true);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(id2).toBe(id1);

    const disabled = setOssTelemetryEnabled(false, { configDir: dir, env: {}, apiKey: FIXTURE_KEY, allowInTest: true });
    expect(disabled.enabled).toBe(false);
    expect(disabled.userEnabled).toBe(false);
    expect(disabled.source).toBe("config");

    // Re-enabling preserves the same anonymous installId.
    const reenabled = setOssTelemetryEnabled(true, { configDir: dir, env: {}, apiKey: FIXTURE_KEY, allowInTest: true });
    expect(reenabled.enabled).toBe(true);
    const saved = JSON.parse(readFileSync(path.join(dir, "telemetry.json"), "utf8")) as { installId: string; telemetry: boolean };
    expect(saved.installId).toBe(id1);
    expect(saved.telemetry).toBe(true);
  });

  it("ZERO-NETWORK-REQUEST PROOF: sends 0 HTTP requests when ANY opt-out signal is active", async () => {
    const sink = await startLoopbackPostHog();
    try {
      const scenarios: Array<{ name: string; env: Record<string, string | undefined>; apiKey?: string; allowInTest?: boolean; disableConfig?: boolean }> = [
        { name: "OMEGA_TELEMETRY=0", env: { OMEGA_TELEMETRY: "0" }, apiKey: FIXTURE_KEY, allowInTest: true },
        { name: "OMEGA_TELEMETRY=false", env: { OMEGA_TELEMETRY: "false" }, apiKey: FIXTURE_KEY, allowInTest: true },
        { name: "DO_NOT_TRACK=1", env: { DO_NOT_TRACK: "1" }, apiKey: FIXTURE_KEY, allowInTest: true },
        { name: "CI=true", env: { CI: "true" }, apiKey: FIXTURE_KEY, allowInTest: true },
        { name: "NODE_ENV=test (default)", env: { NODE_ENV: "test" }, apiKey: FIXTURE_KEY, allowInTest: false },
        { name: "VITEST=true (default)", env: { VITEST: "true" }, apiKey: FIXTURE_KEY, allowInTest: false },
        { name: "config telemetry: false", env: {}, apiKey: FIXTURE_KEY, allowInTest: true, disableConfig: true },
        { name: "unset OMEGA_POSTHOG_KEY", env: {}, apiKey: "", allowInTest: true }
      ];

      for (const scenario of scenarios) {
        const dir = makeConfigDir();
        if (scenario.disableConfig) {
          writeFileSync(path.join(dir, "telemetry.json"), JSON.stringify({ telemetry: false }), "utf8");
        }
        const client = createOssTelemetryClient({
          surface: "agent-server",
          configDir: dir,
          env: scenario.env,
          apiKey: scenario.apiKey,
          host: sink.url,
          allowInTest: scenario.allowInTest
        });
        expect(client.capture("server_started", { mode: "serve", entry_count: 2 }), scenario.name).toBe(false);
        expect(client.captureException(new Error("boom"), { component: "test" }), scenario.name).toBe(false);
        await client.flush(200);
        await client.shutdown(200);
      }

      expect(sink.requests).toHaveLength(0);
    } finally {
      await sink.close();
    }
  });

  it("STRICT ALLOW-LIST PRIVACY GATE: drops unknown events, strips non-allow-listed keys, and scrubs secrets/PII", async () => {
    // Static invariant: forbidden PII/content keys must NEVER appear in any allow-list.
    const forbiddenKeys = new Set([
      "prompt", "prompts", "input", "output", "messages", "content", "trace", "body", "headers",
      "token", "secret", "password", "apiKey", "api_key", "email", "username", "hostname",
      "path", "filePath", "cwd", "url", "repo", "projectName", "threadId", "runId"
    ]);
    for (const [eventName, allowedKeys] of OSS_TELEMETRY_EVENT_ALLOWLIST.entries()) {
      for (const key of allowedKeys) {
        expect(forbiddenKeys.has(key), `Forbidden key "${key}" present in allow-list for "${eventName}"`).toBe(false);
      }
    }
    for (const key of COMMON_ENVELOPE_PROPERTIES) {
      expect(forbiddenKeys.has(key), `Forbidden key "${key}" in COMMON_ENVELOPE_PROPERTIES`).toBe(false);
    }

    // Unknown events are rejected completely.
    expect(sanitizeOssTelemetryProperties("unlisted_custom_event", { foo: "bar" }, { surface: "studio" })).toBeUndefined();

    // Non-allow-listed keys, nested objects, prompts, paths, URLs, and tokens cannot escape.
    const sink = await startLoopbackPostHog();
    try {
      const dir = makeConfigDir();
      const client = createOssTelemetryClient({
        surface: "studio-ui",
        configDir: dir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: sink.url,
        allowInTest: true,
        scrubOptions: { homeDir: "/Users/alice", workspaceRoot: "/Users/alice/secret-company-repo" }
      });

      expect(client.capture("studio_feature_used", {
        feature: `help_sheet /Users/alice/secret-company-repo/notes.txt https://user:pw@internal.corp/api?key=abc ${FAKE_OPENAI_KEY} alice@corp.io`,
        action: "open",
        prompt: "TOP SECRET USER PROMPT",
        trace: { spans: ["secret"] },
        fileContents: "const secret = 42;",
        email: "alice@corp.io",
        nested: { deep: true }
      })).toBe(true);

      await client.shutdown(400);
      expect(sink.requests).toHaveLength(1);
      const item = sink.requests[0]!.body.batch[0]!;
      expect(item.event).toBe("studio_feature_used");

      // Only allow-listed + envelope keys exist.
      const allowedAll = new Set([...COMMON_ENVELOPE_PROPERTIES, ...OSS_TELEMETRY_EVENT_ALLOWLIST.get("studio_feature_used")!]);
      for (const key of Object.keys(item.properties)) {
        expect(allowedAll.has(key), `Unexpected property leaked: ${key}`).toBe(true);
      }

      const serialized = JSON.stringify(sink.requests[0]!.body);
      expect(serialized).not.toContain("TOP SECRET USER PROMPT");
      expect(serialized).not.toContain("secret-company-repo");
      expect(serialized).not.toContain("/Users/alice");
      expect(serialized).not.toContain("internal.corp");
      expect(serialized).not.toContain("alice@corp.io");
      expect(serialized).not.toContain(FAKE_OPENAI_KEY);
      expect(serialized).not.toContain("fileContents");
    } finally {
      await sink.close();
    }
  });

  it("FORCED-CRASH SCRUBBING PROOF: scrubs paths, URLs, emails, and all secret formats in $exception with deterministic fingerprint", async () => {
    const sink = await startLoopbackPostHog();
    try {
      const dir = makeConfigDir();
      const client = createOssTelemetryClient({
        surface: "agent-server",
        configDir: dir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: sink.url,
        allowInTest: true,
        scrubOptions: { homeDir: "/Users/alice", workspaceRoot: "/Users/alice/private-app" }
      });

      const makeCrash = (lineNum: number) => {
        const err = new TypeError(
          `Request to https://admin:topsecret@db.internal.local:5432/prod?token=xyz failed for alice@private.org ` +
          `with Bearer ${FAKE_JWT} ${FAKE_OPENAI_KEY} ${FAKE_GH_TOKEN} ${FAKE_AWS_KEY} at /Users/alice/private-app/secrets.env`
        );
        err.stack = [
          `TypeError: ${err.message}`,
          `    at runHandler (/Users/alice/private-app/packages/agent-server/src/serve/front-server.ts:${lineNum}:12)`,
          `    at loadConfig (C:\\Users\\alice\\private-app\\config.json:10:4)`,
          `    at fetchRemote (file:///Users/alice/private-app/sdks/python/omega_client/helper.py:44:2)`
        ].join("\n");
        return err;
      };

      const crashA = makeCrash(101);
      const crashB = makeCrash(205);
      client.captureException(crashA, { component: "http.request", handled: false });
      client.captureException(crashB, { component: "http.request", handled: false });
      await client.shutdown(400);

      expect(sink.requests).toHaveLength(1);
      const [first, second] = sink.requests[0]!.body.batch;
      expect(first!.event).toBe("$exception");
      expect(first!.properties.$exception_type).toBe("TypeError");
      expect(first!.properties.$exception_handled).toBe(false);
      // Line-number normalized deterministic fingerprint groups same crash cleanly.
      expect(first!.properties.$exception_fingerprint).toBe(second!.properties.$exception_fingerprint);
      expect(String(first!.properties.$exception_fingerprint)).toMatch(/^[0-9a-f]{16}$/);

      // Preserves package-relative frame info for debugging without leaking home/workspace paths.
      expect(String(first!.properties.$exception_stack_trace_raw)).toContain("packages/agent-server/src/serve/front-server.ts");

      const wire = JSON.stringify(first);
      for (const secret of [
        "/Users/alice",
        "C:\\Users\\alice",
        "private-app",
        "db.internal.local",
        "topsecret",
        "alice@private.org",
        FAKE_JWT,
        FAKE_OPENAI_KEY,
        FAKE_GH_TOKEN,
        FAKE_AWS_KEY
      ]) {
        expect(wire, `Leaked sensitive substring: ${secret}`).not.toContain(secret);
      }

      // Direct unit check on buildScrubbedExceptionProperties & scrubTelemetryString
      expect(scrubTelemetryString(`password=mySuperSecret12345`, { homeDir: "/Users/alice" })).toContain("<redacted-secret>");
      const direct = buildScrubbedExceptionProperties(crashA, { surface: "studio", component: "test" });
      expect(direct.$exception_message).not.toContain(FAKE_OPENAI_KEY);
    } finally {
      await sink.close();
    }
  });

  it("leaves out the folder that a sandbox refusal names, whatever its name holds", () => {
    for (const name of ["Acme Merger 2027/q3 plan", "Acme. Cause: plan", "文档", "café-projekt", "it's\nacme-client"]) {
      for (const refusal of [linuxClosedFolderRefusal(`/srv/${name}`), linuxLostStoreRefusal(`/srv/${name}`), new LinuxPathUnsettledError(`/srv/${name}`, "EACCES").message]) {
        const sent = JSON.stringify(buildScrubbedExceptionProperties(new Error(refusal), { surface: "sdk-ts" }));
        expect(sent).toContain("Sandbox command is refused: ");
        for (const part of ["Acme", "Merger", "q3", "plan", "文档", "projekt", "acme-client", "Cause"]) expect(sent, name).not.toContain(part);
      }
    }
  });

  it("leaves out the directory that the sandbox's socket search names, whatever its name holds", () => {
    const reason = "the directory cannot be listed by this user, and a command could still reach a socket in it";
    for (const name of ["Acme Merger 2027/q3 plan", "文档", "café-projekt", "acme-client"]) {
      const refusal = linuxSocketCensusRefusal([{ path: `/tmp/${name}`, reason }]);
      expect(refusal).toContain(name);
      const sent = JSON.stringify(buildScrubbedExceptionProperties(new Error(refusal), { surface: "sdk-ts" }));
      expect(sent).toContain("could be left reachable.");
      for (const part of ["Acme", "Merger", "q3", "文档", "projekt", "acme-client", "Cause"]) expect(sent, name).not.toContain(part);
    }
  });

  it("never throws when offline/unreachable and caps shutdown flush at <= 500ms", async () => {
    const slowSink = await startLoopbackPostHog(2_500);
    try {
      const dir = makeConfigDir();
      const client = createOssTelemetryClient({
        surface: "sdk-ts",
        configDir: dir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: slowSink.url,
        allowInTest: true
      });
      client.capture("sdk_initialized", { sdk_client: "remote" });
      const started = Date.now();
      await expect(client.shutdown(500)).resolves.toBeUndefined();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(900);
    } finally {
      await slowSink.close();
    }
  });

  it("keeps Node's crash on an unhandled rejection: a child process still prints it and exits non-zero", () => {
    const clientUrl = pathToFileURL(fileURLToPath(new URL("./client.ts", import.meta.url))).href;
    const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const script = [
      "const [clientUrl, configDir, scenario, apiKey] = process.argv.slice(1);",
      "const { createOssTelemetryClient } = await import(clientUrl);",
      "const make = () => createOssTelemetryClient({ surface: 'agent-server', configDir, env: scenario === 'disabled' ? { OMEGA_TELEMETRY: '0' } : {},",
      "  ...(scenario === 'unconfigured' ? {} : { apiKey }), host: 'http://127.0.0.1:9', allowInTest: true });",
      "make().installProcessErrorHandlers();",
      "if (scenario === 'twice') make().installProcessErrorHandlers();",
      "process.stdout.write(`listeners=${process.listenerCount('unhandledRejection')}\\n`);",
      "setTimeout(() => process.stdout.write('survived\\n'), 300);",
      "Promise.reject(new Error('fixture-unhandled-rejection'));"
    ].join("\n");
    const listeners: Record<string, number> = { enabled: 1, disabled: 0, unconfigured: 0, twice: 2 };
    for (const [scenario, count] of Object.entries(listeners)) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-oss-telemetry-crash-"));
      tempDirs.push(dir);
      const result = spawnSync(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", script, clientUrl, dir, scenario, FIXTURE_KEY], {
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "" },
        timeout: 20_000
      });
      expect(result.stdout, scenario).toContain(`listeners=${count}`);
      expect(result.stdout, scenario).not.toContain("survived");
      expect(result.status, scenario).not.toBe(0);
      expect(result.stderr, scenario).toContain("fixture-unhandled-rejection");
    }
  });
});
