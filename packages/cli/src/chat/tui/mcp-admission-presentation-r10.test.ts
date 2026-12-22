import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "../config.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const originalEnv = process.env;
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
// Activated registry bytes, known-secret-values.ts:271. The expected message is never an error cause.
const refusalText = "omega: a held credential value was refused earlier. Full-screen chat turns are blocked for the rest of this process, as are saves that need the full credential list. Restart Omega to clear this state.";
let root: string;
let core: typeof import("@omega/core");
let registry: typeof import("../../connect/known-secret-values.js");
let config: typeof import("../config.js");
let controller: ChatTuiController | undefined;
let cleanupInk: (() => void) | undefined;
let releaseIo: (() => void) | undefined;
let ready = false;
let settled = false;
let calls = 0;
const messages: string[] = [];
const handlers: TuiEventHandlers = {
  onMessage: (message) => { messages.push(message.text); },
  onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
  onStatus: (status) => { if (status.sessionReady) ready = true; if (status.settledTurn) settled = true; },
  onApproval: () => {}, onModelOptions: () => {}, onExit: () => {},
};
class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate() { calls += 1; return { content: "ordinary answer" }; }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    calls += 1;
    yield { kind: "model.stream.completed", response: { content: "ordinary answer" } };
  }
}
function fill(): void {
  const prefix = synthetic();
  registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, i) => `${prefix}_${i}`));
}
function refuse(): void {
  try { registry.registerHeldSecretValues([42 as unknown as string]); } catch { /* Real process-lifetime latch. */ }
}
async function configure(servers: readonly ChatMcpServerConfig[]): Promise<void> {
  const file = config.userChatConfigPath(process.env);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
}
beforeEach(async () => {
  vi.resetModules();
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(fs.readFile).mockImplementation(actualFs.readFile);
  root = await fs.mkdtemp(path.join(tmpdir(), "omega-nt03-presentation-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  registry = await import("../../connect/known-secret-values.js");
  config = await import("../config.js");
  vi.spyOn(core.McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(core.McpHttpClient.prototype, "listTools").mockResolvedValue([]);
  ready = false; settled = false; calls = 0; messages.length = 0;
  await configure([]);
}, 60_000);
afterEach(async () => {
  releaseIo?.(); releaseIo = undefined;
  cleanupInk?.(); cleanupInk = undefined;
  try { await controller?.shutdown?.(); } finally {
    controller = undefined;
    vi.restoreAllMocks();
    process.env = originalEnv;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});
async function create() {
  const sessions = await import("../session-store-v2.js");
  const workspaceRoot = path.join(root, "workspace");
  await fs.mkdir(workspaceRoot, { recursive: true });
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const file = path.join(root, "sessions.json");
  const store = new sessions.ChatSessionStoreV2(file, { notify: () => undefined });
  const { createLiveTuiController } = await import("./live-controller.js");
  controller = createLiveTuiController({
    io: { provider: new ReplyProvider(), memory: new core.InMemoryMemoryStore(), sessionStore: store, workspace: workspaceRoot, env: process.env },
    args: ["--model", "fixture", "--no-society-auto", "--session", "r10-live"], workspaceRoot,
  });
  return { live: controller, store, storeRoot: sessions.chatSessionStoreV2Root(file), workspaceRoot };
}

// Only record-read IO is suspended. The real update, collector, latch, serializer and post-turn lane run.
for (const mode of ["latch", "ordinary", "io-error"] as const) {
  it(mode === "latch" ? "L1" : mode === "ordinary" ? "C1" : "C2", async () => {
    const { live, store, storeRoot } = await create();
    await live.start(handlers);
    expect(ready, "case checkpoint controller ready").toBe(true);
    let checkpointActive = false;
    let checkpointDone = false;
    let entered = false;
    let heldFile = "";
    const updateFrom = store.updateFrom.bind(store); // only transcript saves use it
    vi.spyOn(store, "updateFrom").mockImplementation(async (...args) => {
      if (!settled) return updateFrom(...args);
      checkpointActive = true;
      try { return await updateFrom(...args); } finally { checkpointDone = true; }
    });
    const { readFile: read } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const gate = new Promise<void>((resolve) => { releaseIo = resolve; });
    const suspendedRead = (async (...args: Parameters<typeof fs.readFile>) => {
      const result = await read(...args);
      if (checkpointActive && !entered && String(args[0]).startsWith(path.join(storeRoot, "records") + path.sep)) {
        entered = true; heldFile = String(args[0]);
        await gate;
        if (mode === "io-error") throw new Error("fixture transport unavailable");
      }
      return result;
    }) as typeof fs.readFile;
    vi.mocked(fs.readFile).mockImplementation(suspendedRead);
    live.submit("ordinary orchard question");
    await vi.waitFor(() => expect(entered, "case checkpoint reaches suspended record IO after successful settle").toBe(true), { timeout: 30_000 });
    const before = await read(heldFile, "utf8");
    const indexBefore = await read(path.join(storeRoot, "index.json"), "utf8");
    expect.soft(settled && calls > 0, "case checkpoint successful provider turn settles first").toBe(true);
    expect.soft(messages.some((text) => text === "ordinary answer"), "case checkpoint successful reply already visible").toBe(true);
    expect.soft(messages.includes(refusalText), "case checkpoint no refusal before latch").toBe(false);
    if (mode === "latch") refuse();
    releaseIo?.();
    await vi.waitFor(() => expect(checkpointDone, "case checkpoint IO completes").toBe(true), { timeout: 30_000 });
    // Drain promise continuations while the controller is still live: shutdown suppresses presentation.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const after = await read(heldFile, "utf8");
    const indexAfter = await read(path.join(storeRoot, "index.json"), "utf8");
    expect.soft(messages.includes(refusalText) === (mode === "latch"), "case checkpoint completed refusal is visible without another submit").toBe(true);
    expect.soft(registry.isHeldSecretAdmissionRefused() === (mode === "latch"), "case checkpoint only admission refusal latches").toBe(true);
    if (mode === "latch") {
      expect.soft(after === before && indexAfter === indexBefore, "case checkpoint latched record and index stay byte-identical").toBe(true);
      expect.soft(!after.includes("ordinary answer"), "case checkpoint refused transcript not persisted").toBe(true);
    } else if (mode === "ordinary") {
      expect.soft(after.includes("ordinary answer"), "case checkpoint ordinary successful transcript persists").toBe(true);
    }
    expect.soft(!messages.some((text) => text.includes("TUI-TURN-001")), "case checkpoint never forces a provider failure").toBe(true);
  }, 90_000);
}

async function submitCommand(view: { stdin: { write: (text: string) => void }; lastFrame: () => string | undefined }, command: string): Promise<void> {
  const { COMPOSER_ALT_ENTER_MS } = await import("./terminal-input.js");
  view.stdin.write(command);
  await vi.waitFor(() => expect((view.lastFrame() ?? "").includes(command), "case command draft visible").toBe(true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  view.stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(!/run command/i.test(view.lastFrame() ?? ""), "case command menu dismissed").toBe(true));
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  view.stdin.write("\r");
}
for (const kind of ["reconnect", "probe"] as const) {
  for (const marked of [true, false]) {
    it(kind === "reconnect" ? marked ? "L2" : "C3" : marked ? "L3" : "C4", async () => {
      const { live, workspaceRoot } = await create();
      const start = live.start.bind(live);
      vi.spyOn(live, "start").mockImplementation((h) => start({ ...h,
        onStatus: (status) => { handlers.onStatus(status); h.onStatus(status); },
      }));
      const { ChatApp } = await import("./App.js");
      const { createElement } = await import("react");
      const { createTrackedInkRenderer } = await import("./ink-test-renderer.test-helper.js");
      const ink = createTrackedInkRenderer();
      cleanupInk = ink.cleanup;
      const status: TuiStatus = { model: "fixture", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
      const view = ink.render(createElement(ChatApp, { controller: live, initialStatus: status, columns: 240, workspaceRoot, env: process.env }));
      await vi.waitFor(() => expect(ready, "case command real controller ready").toBe(true), { timeout: 30_000 });
      let rejected = false;
      let nominal = false;
      const mcp = live as ChatTuiController & Required<Pick<ChatTuiController, "reconnectMcp" | "probeAddMcpServer">>;
      if (marked) {
        fill();
        const needle = synthetic();
        if (kind === "reconnect") {
          await configure([{ name: "fixture", command: "never-spawned", enabled: false, env: { FI_API_KEY: needle } }]);
        } else {
          vi.mocked(core.McpStdioClient.prototype.listTools).mockImplementation(async () => {
            registry.registerHeldSecretValues([needle]);
            return [];
          });
        }
      }
      if (kind === "reconnect") {
        const reconnect = live.reconnectMcp!.bind(live);
        vi.spyOn(mcp, "reconnectMcp").mockImplementation(async (...args) => {
          try { if (!marked) throw new Error("fixture transport unavailable"); return await reconnect(...args); }
          catch (error) { rejected = true; nominal = core.isMcpCredentialAdmissionError(error); throw error; }
        });
      } else {
        const probe = live.probeAddMcpServer!.bind(live);
        vi.spyOn(mcp, "probeAddMcpServer").mockImplementation(async (...args) => {
          try { if (!marked) throw new Error("fixture transport unavailable"); return await probe(...args); }
          catch (error) { rejected = true; nominal = core.isMcpCredentialAdmissionError(error); throw error; }
        });
      }
      const command = kind === "reconnect" ? "/mcp reconnect fixture" : "/mcp add fixture never-spawned";
      await submitCommand(view, command);
      await vi.waitFor(() => expect(rejected, "case command refusal reaches real App catch").toBe(true), { timeout: 30_000 });
      const { safeTuiError } = await import("./error-safety.js");
      const ordinaryText = kind === "reconnect" ? safeTuiError("TUI-MCP-004", "MCP reconnect") : safeTuiError("TUI-MCP-003", "MCP probe");
      // Wait for either old or new command response, not for a later ordinary turn.
      const screen = () => (view.lastFrame() ?? "").replace(/\s+/g, " ");
      await vi.waitFor(() => expect(screen().includes(refusalText) || screen().includes(ordinaryText), "case command response rendered").toBe(true));
      expect.soft(nominal === marked, "case command nominal cause preserved").toBe(true);
      expect.soft(registry.isHeldSecretAdmissionRefused() === marked, "case command real latch agrees with admission refusal").toBe(true);
      expect.soft(screen().includes(refusalText) === marked, "case command shared restart message immediately visible").toBe(true);
      expect.soft(screen().includes(ordinaryText) === !marked, "case command ordinary transport copy unchanged only for ordinary failure").toBe(true);
      expect.soft(calls === 0, "case command no later provider submit required").toBe(true);
    }, 90_000);
  }
}
