import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  withBuiltInToolIdentity,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolDefinition
} from "@omega/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { codeWorkerTerminalToolOptions } from "../code-worker-chat-runtime.js";
import { loadTuiSimFixtureTools } from "../chat/tui-sim-fixture-tools.js";
import { resolveWorkspaceTuiControllerSelection } from "../chat/tui/workspace-controller.js";
import { maybeRunChatTui } from "./tui-routing.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";

/**
 * `omega chat` accepted launch flags it never read. Each row below runs the real launch path
 * (`chatCommand`, or `maybeRunChatTui` for the full-screen route) in a fresh HOME, OMEGA_HOME and
 * OMEGA_BRAIN_DIR, and checks only what the operator sees: the exit code, the printed refusal, whether a
 * turn ran, and whether a browser action ran. The controls show the paths that do read each flag still
 * work. The flag lists are written out here, not imported, so the file states the contract on its own.
 */

/** The flags only `omega code-worker chat` reads (`code-worker-chat-runtime.ts`). */
const CODE_WORKER_VALUE_FLAGS = [
  "--model-retries", "--tool-timeout-ms", "--max-stdout-chars", "--max-stderr-chars",
  "--context-compact-fraction", "--context-compaction-input-chars", "--context-compaction-keep-recent",
  "--context-engage-min-tokens", "--context-max-fresh-starts", "--context-stall-turns",
  "--context-stuck-repeats", "--context-window-max",
  // Chat accepted these and read none of them; only the code-worker runtime does (code-worker-chat-runtime.ts,
  // code-worker-mailbox-bridge.ts). Nothing passes them to `omega chat`: the bridges in examples/ call `code-worker chat`.
  "--executed-verify-retries", "--adversarial-verify-retries", "--resume-interactive-session", "--session-id",
] as const;
const CODE_WORKER_BOOL_FLAGS = [
  "--alpha-parity", "--minimal", "--deep-ports", "--context-compaction", "--no-model-retry", "--no-command-approval",
  "--executed-verify", "--inherit-env", "--save-interactive-session",
] as const;

// A browser stub with no Chromium: one read-only `browser_snapshot` tool, annotated as the real provider
// annotates its reads, including the built-in identity stamped by browserToolAnnotations.
// The no-identity control below must still be refused: a familiar name and read-only hints are not provenance.
const browserStub = vi.hoisted(() => ({ snapshotRuns: 0, builtIn: true }));
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => undefined,
    lockAgentInput: () => undefined,
    unlockAgentInput: () => undefined,
    isAgentInputLocked: () => false
  }),
  createBrowserToolsForProvider: () => [
    {
      name: "browser_snapshot",
      description: "Capture the current page's accessibility snapshot.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        ...(browserStub.builtIn ? withBuiltInToolIdentity("browser_snapshot", {}) : {}),
        title: "browser_snapshot",
        readOnly: true,
        destructive: false,
        idempotent: false,
        openWorld: true,
        risk: "high",
        approval: { mode: "on-risk", reason: "Browser control can use logged-in sessions and external services." }
      },
      async execute() {
        browserStub.snapshotRuns += 1;
        return { ok: true, text: "fixture page" };
      }
    } as unknown as ToolDefinition
  ],
  createOmegaBrowserTools: () => []
}));

const scratch = mkdtempSync(path.join(tmpdir(), "omega-launch-flag-truth-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  browserStub.builtIn = true;
});

/** A fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR for one launch, in the io env and the process env. */
function freshEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(home, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
    ...extra
  };
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const) vi.stubEnv(name, env[name]!);
  return env;
}

async function launch(
  args: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly provider?: ModelProvider; readonly trusted?: boolean } = {}
): Promise<{ readonly code: number; readonly text: string }> {
  const chunks: string[] = [];
  const env = freshEnv(options.env);
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  // `trusted`: the operator trusted the workspace. A directory with no decision is reduced, which withholds the
  // `/browser auto` waiver and stops a run nobody can answer at its first network tool.
  if (options.trusted === true) recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    ...(options.provider !== undefined ? { provider: options.provider } : {})
  });
  return { code, text: chunks.join("") };
}

/** The flags the refusal lists as supported. */
function supportedFlags(text: string): string[] {
  const line = text.split("\n").find((entry) => entry.startsWith("Supported flags: ")) ?? "";
  return line.slice("Supported flags: ".length).split(", ");
}

describe("flags only omega code-worker reads are refused by omega chat, naming that command", () => {
  for (const flag of [...CODE_WORKER_VALUE_FLAGS, ...CODE_WORKER_BOOL_FLAGS]) {
    const takesValue = (CODE_WORKER_VALUE_FLAGS as readonly string[]).includes(flag);
    it(`${flag}: exit 1 before any turn, with the code-worker command to run instead`, async () => {
      const result = await launch([flag, ...(takesValue ? ["5"] : []), "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`omega chat did not start: unknown flag ${flag}.`);
      expect(result.text).toContain(
        `${flag} is an omega code-worker flag that omega chat never read: run omega code-worker chat --task "<task>" ${flag}${takesValue ? " <value>" : ""}.`
      );
      expect(supportedFlags(result.text)).not.toContain(flag);
      expect(result.text).not.toContain("Echo: hello");
    }, 30_000);
  }

  it("the --flag=value form is refused the same way", async () => {
    const result = await launch(["--tool-timeout-ms=5000", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("run omega code-worker chat --task \"<task>\" --tool-timeout-ms <value>.");
  }, 30_000);

  it("names chat's own flag where chat has one for the same intent", async () => {
    expect((await launch(["--model-retries", "3", "hello"])).text).toContain("In omega chat, the retry count is --max-retries <n>.");
    expect((await launch(["--no-model-retry", "hello"])).text).toContain("In omega chat, --max-retries 0 turns retries off.");
    expect((await launch(["--minimal", "hello"])).text).toContain("In omega chat, --lean (or --organs lean) builds the agent without its organs.");
    expect((await launch(["--session-id", "s1", "hello"])).text).toContain("In omega chat, the session id is --session <id>.");
  }, 60_000);

  it("the full-screen route refuses before it mounts", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--context-window-max", "128000"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("run omega code-worker chat --task \"<task>\" --context-window-max <value>.");
  });

  it("control: chat's own --max-retries and --lean still start a session", async () => {
    const result = await launch(["--backend", "echo", "--max-retries", "0", "--lean", "hello"]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
  }, 30_000);

  it("control: omega code-worker still reads them", () => {
    expect(codeWorkerTerminalToolOptions(["--tool-timeout-ms", "5000", "--max-stdout-chars", "4000", "--max-stderr-chars", "3000"], {}))
      .toMatchObject({ defaultTimeoutMs: 5000, maxStdoutChars: 4000, maxStderrChars: 3000 });
  });
});

function isSideRequest(request: ModelRequest): string | undefined {
  if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
  const extractor = request.messages.some(
    (message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor")
  );
  return extractor
    ? JSON.stringify({ deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: [] })
    : undefined;
}

/** Asks for one `browser_snapshot`, then answers once it has the tool result back. */
class BrowserSnapshotProvider implements ModelProvider {
  readonly id = "fixture-browser";
  readonly supports = ["text"] as const;
  private respond(request: ModelRequest): ModelResponse {
    const side = isSideRequest(request);
    if (side !== undefined) return { content: side };
    return request.messages.some((message) => message.role === "tool")
      ? { content: "snapshot step finished" }
      : { content: "", toolCalls: [{ id: "call-browser-snapshot", name: "browser_snapshot", arguments: {} }] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const call of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall: call };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function snapshotResult(text: string): { readonly ok?: boolean } | undefined {
  const record = text.split("\n").find((line) => line.startsWith("{\"turn\":"));
  const parsed = record === undefined ? undefined : (JSON.parse(record) as { toolResults?: { name: string; ok?: boolean }[] });
  return parsed?.toolResults?.find((result) => result.name === "browser_snapshot");
}

describe("--browser-approve works in line mode as in the full-screen terminal", () => {
  it("with --browser-approve a read-only browser action asks first; with nobody to ask it does not run", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "--browser-approve", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(0);
    expect(snapshotResult(result.text)).toMatchObject({ ok: false });
  }, 60_000);

  it("control: without it the read-only browser action runs unattended (the shipped `auto`)", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(1);
    expect(snapshotResult(result.text)).toMatchObject({ ok: true });
  }, 60_000);

  it("without a built-in identity, the same browser name and read-only hints do not authorize an unattended call", async () => {
    browserStub.snapshotRuns = 0;
    browserStub.builtIn = false;
    const result = await launch(["--json", "--lean", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(0);
    expect(snapshotResult(result.text)).toMatchObject({ ok: false });
  }, 60_000);

  it("control: full-access mode still approves browser actions without asking, with --browser-approve too (as the help says)", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "--dangerously-allow-all-tools", "--browser-approve", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(1);
    expect(snapshotResult(result.text)).toMatchObject({ ok: true });
  }, 60_000);
});

describe("--tui-sim-tool-fixture is a harness input, accepted only with OMEGA_TUI_SIM=1", () => {
  const fixturePath = path.join(scratch, "fixture.json");
  writeFileSync(fixturePath, `${JSON.stringify({ kind: "omega-tui-sim-tool-fixture/v1", domain: "webarena", instructions: "fixture instructions" })}\n`);

  it("without the switch it is refused and is not listed as supported", async () => {
    const result = await launch(["--tui-sim-tool-fixture", fixturePath, "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("omega chat did not start: unknown flag --tui-sim-tool-fixture.");
    expect(result.text).toContain("--tui-sim-tool-fixture is a TUI simulation harness input: omega chat accepts it only with OMEGA_TUI_SIM=1 set, as the harness does.");
    expect(supportedFlags(result.text)).not.toContain("--tui-sim-tool-fixture");
  }, 30_000);

  it("the full-screen route refuses it too without the switch", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--tui-sim-tool-fixture", fixturePath], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("OMEGA_TUI_SIM=1");
  });

  it("control: with OMEGA_TUI_SIM=1 the launch starts and the path is not read as the prompt", async () => {
    const result = await launch(["--backend", "echo", "--tui-sim-tool-fixture", fixturePath, "hello"], { env: { OMEGA_TUI_SIM: "1" } });
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
    expect(result.text).not.toContain(`Echo: ${fixturePath}`);
  }, 30_000);

  it("control: the full-screen terminal's reader still loads the fixture", () => {
    expect(loadTuiSimFixtureTools({ args: ["--tui-sim-tool-fixture", fixturePath], env: {}, workspaceRoot: scratch }).instructions)
      .toBe("fixture instructions");
  });
});

describe("remote-workspace flags: daemon-only flags need a daemon transport, values are checked", () => {
  const server = "http://127.0.0.1:9";
  const key = ["workspace", "fixture", "key"].join("-");

  for (const [flag, value] of [["--url", server], ["--server", server], ["--server-url", server], ["--api-key", key]] as const) {
    it(`${flag} without a daemon transport is refused, naming the transports that read it`, async () => {
      const result = await launch([flag, value, "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`${flag} is read only with --workspace-transport daemon, remote or workspace, so without one it would be ignored.`);
      expect(result.text).toContain("To attach to a workspace server, pass --workspace-server <url>");
      expect(result.text).not.toContain("Echo: hello");
    }, 30_000);
  }

  it("--api-key also says where a model key goes", async () => {
    expect((await launch(["--api-key", key, "hello"])).text).toContain("run `omega login <vendor> --api-key`");
  }, 30_000);

  it("--server with --workspace-transport local is refused", async () => {
    const result = await launch(["--workspace-transport", "local", "--server", server, "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--server is read only with --workspace-transport daemon, remote or workspace, so with --workspace-transport local it would be ignored.");
  }, 30_000);

  for (const flag of ["--workspace-transport", "--tui-workspace-transport"]) {
    it(`an unknown ${flag} value is refused, naming the accepted values`, async () => {
      const result = await launch([flag, "daemn", "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`${flag} is local, daemon, remote or workspace, not "daemn".`);
    }, 30_000);
  }

  it("the --flag=value form of the transport is checked too", async () => {
    const result = await launch(["--workspace-transport=daemn", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-transport is local, daemon, remote or workspace, not \"daemn\".");
  }, 30_000);

  it("a transport flag with no value is refused", async () => {
    const result = await launch(["--workspace-transport", "--lean", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-transport needs a value: local, daemon, remote or workspace.");
  }, 30_000);

  it("a --workspace-mode other than agent or society is refused", async () => {
    const result = await launch(["--workspace-mode", "rw", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-mode is agent or society, not \"rw\".");
  }, 30_000);

  it("a workspace runtime value is validated before startup", async () => {
    const result = await launch(["--workspace-runtime", "docker", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-runtime must be native or wsl:<distribution>, not \"docker\".");
  }, 30_000);

  it("the --flag=value form of workspace runtime is checked too", async () => {
    const result = await launch(["--workspace-runtime=native", "hello"]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
  }, 30_000);

  it("the full-screen route refuses an unknown mode before it mounts", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--workspace-mode", "rw"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("--workspace-mode is agent or society, not \"rw\".");
  });

  it("control: --workspace-transport local starts the local session", async () => {
    const result = await launch(["--backend", "echo", "--workspace-transport", "local", "hello"]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
  }, 30_000);

  it("control: with a daemon transport the full-screen controller reads the server, its key and the mode", () => {
    expect(resolveWorkspaceTuiControllerSelection(
      ["--workspace-transport", "daemon", "--server", server, "--api-key", key, "--workspace-mode", "society"],
      {}
    )?.options).toMatchObject({ baseUrl: server, apiKey: key, mode: "society" });
  });

  it("control: the server address is --workspace-server, else --url/--server/--server-url, else a server variable, else the default (as the help says)", () => {
    const other = "http://127.0.0.1:7";
    const variable = { OMEGA_SERVER_URL: "http://127.0.0.1:6", OMEGA_WORKSPACE_TUI_SERVER_URL: "http://127.0.0.1:5" };
    const baseUrl = (args: readonly string[], env: NodeJS.ProcessEnv) => resolveWorkspaceTuiControllerSelection(args, env)?.options.baseUrl;
    expect(baseUrl(["--workspace-transport", "daemon", "--workspace-server", other, "--url", server], variable)).toBe(other);
    for (const flag of ["--url", "--server", "--server-url"]) {
      expect(baseUrl(["--workspace-transport", "daemon", flag, server], variable)).toBe(server);
    }
    expect(baseUrl(["--workspace-transport", "daemon"], variable)).toBe("http://127.0.0.1:5");
    expect(baseUrl(["--workspace-transport", "daemon"], { OMEGA_SERVER_URL: "http://127.0.0.1:6" })).toBe("http://127.0.0.1:6");
    expect(baseUrl(["--workspace-transport", "daemon"], {})).toBe("http://127.0.0.1:8787");
  });

  it("the full-screen controller reads the --flag=value form the launch check accepts", () => {
    expect(resolveWorkspaceTuiControllerSelection(["--workspace-transport=remote", `--url=${server}`, "--workspace-mode=agent"], {})?.options)
      .toMatchObject({ baseUrl: server, mode: "agent" });
  });

  it("the controller fails closed on the same values when a caller skips the launch check", () => {
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-transport", "daemn"], {})).toThrow("not \"daemn\"");
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-server", server, "--workspace-mode", "rw"], {})).toThrow("not \"rw\"");
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-remote", "--api-key", key], {})).toThrow("--api-key is read only");
  });
});
