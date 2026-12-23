import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "./acpClient.js";
import { activateWithApi } from "./extension.js";
import { createVsCodeTelemetryClient } from "./telemetry.js";
import type { VsCodeApi, VsCodeUri } from "./vscode-types.js";

const FIXTURE_KEY = ["phc", "vscodetestkey0123456789abcdef012"].join("_");
const FAKE_OPENAI_KEY = ["sk", "proj", "vscodecrash0123456789abcdef012"].join("-");

async function startLoopbackPostHog() {
  const batches: Array<{ api_key: string; batch: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }> }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        batches.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        /* ignore */
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":1}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    batches,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeUri(p: string): VsCodeUri {
  return { scheme: "file", path: p, fsPath: p, toString: () => `file://${p}` };
}

function createMockVsCode(options: { isTelemetryEnabled?: boolean; settingEnabled?: boolean } = {}) {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  let telemetryListener: ((enabled: boolean) => void) | undefined;

  class MockEmitter<T> {
    event = () => ({ dispose: () => undefined });
    fire(_data: T): void { /* noop */ }
    dispose(): void { /* noop */ }
  }

  const vscode: VsCodeApi = {
    Uri: { file: makeUri, parse: makeUri },
    EventEmitter: MockEmitter,
    env: {
      isTelemetryEnabled: options.isTelemetryEnabled ?? true,
      onDidChangeTelemetryEnabled: (listener) => {
        telemetryListener = listener;
        return { dispose: () => undefined };
      }
    },
    workspace: {
      workspaceFolders: [{ uri: makeUri("/Users/alice/secret-repo"), name: "secret-repo" }],
      fs: {
        writeFile: async () => undefined,
        readFile: async () => new Uint8Array()
      },
      getConfiguration: () => ({
        get: <T,>(key: string, defaultValue?: T): T | undefined => {
          if (key === "telemetry.enabled") return (options.settingEnabled ?? true) as unknown as T;
          return defaultValue;
        }
      }),
      registerTextDocumentContentProvider: () => ({ dispose: () => undefined })
    },
    window: {
      registerWebviewViewProvider: () => ({ dispose: () => undefined }),
      showInformationMessage: vi.fn(async () => undefined),
      showWarningMessage: vi.fn(async () => undefined),
      showErrorMessage: vi.fn(async () => undefined)
    },
    commands: {
      registerCommand: (cmd, cb) => {
        commands.set(cmd, cb);
        return { dispose: () => undefined };
      },
      executeCommand: vi.fn(async () => undefined)
    }
  };
  return { vscode, commands, triggerTelemetryChange: (v: boolean) => telemetryListener?.(v) };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("VS Code extension telemetry & crash scrubbing", () => {
  it("captures vscode_activated, vscode_command_used, and scrubbed $exception without leaking workspace path or secrets", async () => {
    const sink = await startLoopbackPostHog();
    const configDir = mkdtempSync(path.join(tmpdir(), "omega-vs-tel-"));
    dirs.push(configDir);

    try {
      const mock = createMockVsCode({ isTelemetryEnabled: true, settingEnabled: true });
      const telemetry = createVsCodeTelemetryClient({
        vscode: mock.vscode,
        configDir,
        env: {},
        apiKey: FIXTURE_KEY,
        host: sink.url,
        allowInTest: true
      });
      const badAcp = new AcpClient({ command: "nonexistent-omega-bin-xyz", args: [], cwd: tmpdir() });
      activateWithApi(mock.vscode, { extensionPath: "/ext", subscriptions: [] }, { acpClient: badAcp, telemetry });

      // Trigger openChat + failing newSession + scrubbed exception
      await mock.commands.get("omega.openChat")?.();
      await mock.commands.get("omega.newSession")?.();
      telemetry.captureException(
        new Error(`ACP crash in /Users/alice/secret-repo/file.ts with ${FAKE_OPENAI_KEY} alice@corp.io`),
        "acp.bridge",
        true
      );
      await telemetry.shutdown(400);

      const events = sink.batches.flatMap((b) => b.batch);
      const names = events.map((e) => e.event);
      expect(names).toContain("vscode_activated");
      expect(names).toContain("vscode_command_used");
      expect(names).toContain("$exception");

      const wire = JSON.stringify(events);
      expect(wire).not.toContain("/Users/alice");
      expect(wire).not.toContain("secret-repo");
      expect(wire).not.toContain(FAKE_OPENAI_KEY);
      expect(wire).not.toContain("alice@corp.io");
    } finally {
      await sink.close();
    }
  });

  it("ZERO-NETWORK-REQUEST PROOF: sends 0 HTTP requests when vscode.env.isTelemetryEnabled=false, omega.telemetry.enabled=false, OMEGA_TELEMETRY=0, DO_NOT_TRACK=1, or telemetry.json=false", async () => {
    const sink = await startLoopbackPostHog();
    try {
      const scenarios = [
        { name: "vscode.env.isTelemetryEnabled=false", isTelemetryEnabled: false, settingEnabled: true, env: {}, fileOff: false },
        { name: "omega.telemetry.enabled=false", isTelemetryEnabled: true, settingEnabled: false, env: {}, fileOff: false },
        { name: "OMEGA_TELEMETRY=0", isTelemetryEnabled: true, settingEnabled: true, env: { OMEGA_TELEMETRY: "0" }, fileOff: false },
        { name: "DO_NOT_TRACK=1", isTelemetryEnabled: true, settingEnabled: true, env: { DO_NOT_TRACK: "1" }, fileOff: false },
        { name: "telemetry.json false", isTelemetryEnabled: true, settingEnabled: true, env: {}, fileOff: true }
      ];
      for (const s of scenarios) {
        const dir = mkdtempSync(path.join(tmpdir(), "omega-vs-optout-"));
        dirs.push(dir);
        if (s.fileOff) writeFileSync(path.join(dir, "telemetry.json"), JSON.stringify({ telemetry: false }), "utf8");
        const mock = createMockVsCode({ isTelemetryEnabled: s.isTelemetryEnabled, settingEnabled: s.settingEnabled });
        const telemetry = createVsCodeTelemetryClient({
          vscode: mock.vscode,
          configDir: dir,
          env: s.env,
          apiKey: FIXTURE_KEY,
          host: sink.url,
          allowInTest: true
        });
        expect(telemetry.capture("vscode_activated", { acp_mode: "default" }), s.name).toBe(false);
        expect(telemetry.captureException(new Error("boom")), s.name).toBe(false);
        await telemetry.shutdown(200);
      }
      expect(sink.batches).toHaveLength(0);
    } finally {
      await sink.close();
    }
  });
});

describe("VS Code exception scrubber: credential names in any spelling", () => {
  it("masks prefixed env names, JSON-quoted keys and URL credentials", async () => {
    const { scrubVsCodeString } = await import("./telemetry.js");
    for (const [text, value] of [
      ["Command failed: OPENAI_API_KEY=fakekey0001 node x.js", "fakekey0001"],
      ['{"apiKey":"fakekey0002"}', "fakekey0002"],
      ["client_secret=fakekey0003", "fakekey0003"],
      ["amqp://admin:fakekey0004@10.0.0.5:5672/app", "fakekey0004"],
      ["retry with MY_TOKEN=fakekey0005|secret='fakekey0006'", "fakekey0006"],
      ["retry with MY_TOKEN=fakekey0005|secret = fakekey0006", "fakekey0006"]
    ] as const) {
      expect(scrubVsCodeString(text), text).not.toContain(value);
    }
  });
});

describe("VS Code exception scrubber: a value next to another name", () => {
  const VALUE = ["correct", "horse"].join("");

  it("masks the value below a name that has none", async () => {
    const { scrubVsCodeString } = await import("./telemetry.js");
    for (const text of [
      `db:\n  db_secret:\n  password: ${VALUE}\n`,
      `[db]\nrefresh_token = \ntoken = ${VALUE}\n`,
      `bad config client_secret:  token: ${VALUE}`,
      JSON.stringify({ content: `Cookie: sid=abc\nX-Api-Key: ${VALUE}\nok` })
    ]) {
      expect(scrubVsCodeString(text), text).not.toContain(VALUE);
    }
  });

  it("reads a long text in bounded time", async () => {
    const { scrubVsCodeString } = await import("./telemetry.js");
    const started = performance.now();
    for (const seed of ["a", "a-"]) scrubVsCodeString(seed.repeat(60_000 / seed.length));
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(scrubVsCodeString("at git+ssh://ada:pw@host/x")).toBe("at git+ssh://<redacted>@host/x");
  }, 60_000);
});
