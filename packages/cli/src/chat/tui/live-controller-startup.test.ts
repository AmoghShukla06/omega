import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController, type LiveControllerOptions } from "./live-controller.js";
import { tuiMcpToggleOf } from "./mcp-toggle.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/**
 * Startup of the real live controller with real MCP servers (child processes and a loopback HTTP server). A server that
 * never answers must not stop the chat, and no failed start may lose what the user typed.
 */

const sessionStep = vi.hoisted(() => ({ run: undefined as (() => Promise<never>) | undefined }));
vi.mock("../session-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-runtime.js")>();
  return {
    ...actual,
    createChatSessionRuntime: (...args: Parameters<typeof actual.createChatSessionRuntime>) =>
      sessionStep.run?.() ?? actual.createChatSessionRuntime(...args),
  };
});

/** Answers every chat turn with the user's text, and records which tools each request offered. */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly turns: { readonly user: string; readonly tools: readonly string[] }[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    const user = String(
      request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "",
    );
    this.turns.push({ user, tools: request.tools.map((tool) => tool.name) });
    return { content: `answered: ${user}` };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** A stdio MCP server with one tool. It answers after `delayMs`, or exits then when `exits` is set. */
const stdioServer = (name: string, delayMs = 0, exits = false) => ({
  name,
  command: process.execPath,
  trusted: true,
  args: [
    "-e",
    `
    const since = Date.now();
    ${exits ? `setTimeout(() => process.exit(3), ${delayMs});` : ""}
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined || ${String(exits)}) return;
      const result = message.method === "initialize"
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object" } }] };
      setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n"), Math.max(0, ${delayMs} - (Date.now() - since)));
    });`,
  ],
});
/** Starts and reads its input, and never answers. */
const silentServer = (name: string) => ({
  name,
  command: process.execPath,
  args: ["-e", "process.stdin.resume()"],
  trusted: true,
});

const LONG_MESSAGE = `please look at the billing export and ${"check every row of the export, ".repeat(6)}then tell me what is wrong`;

let root: string;
let home: string;
let http: Server | undefined;
let controller: ChatTuiController | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-startup-ws-"));
  home = await mkdtemp(path.join(tmpdir(), "omega-startup-home-"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env: { OMEGA_HOME: home },
  });
});

afterEach(async () => {
  sessionStep.run = undefined;
  await controller?.shutdown?.();
  controller = undefined;
  http?.closeAllConnections();
  http?.close();
  http = undefined;
  for (const dir of [root, home])
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** A loopback HTTP server that accepts every request and never answers. */
async function hungHttpServer(
  name: string,
): Promise<{ readonly name: string; readonly url: string; readonly trusted: true }> {
  http = createServer(() => {});
  await new Promise<void>((resolve) => {
    http!.listen(0, "127.0.0.1", resolve);
  });
  return {
    name,
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    trusted: true,
  };
}

async function launch(
  mcpServers: readonly object[],
  options: Partial<LiveControllerOptions> = {},
  hasComposer = true,
) {
  await writeFile(path.join(home, "config.json"), JSON.stringify({ mcpServers }));
  const provider = new RecordingProvider();
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const returned: string[][] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      messages.push(message);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => {
      status.push(next);
    },
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
    ...(hasComposer
      ? {
          onHeldInputReturned: (texts: readonly string[]) => {
            returned.push([...texts]);
          },
        }
      : {}),
  };
  const live = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: root,
      env: { ...process.env, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain") },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: root,
    ...options,
  });
  controller = live;
  return {
    live,
    provider,
    returned,
    status,
    started: live.start(handlers),
    text: () => messages.map((message) => message.text).join("\n"),
    /** The chat turns that ran for `user`, with the tools each was offered. */
    turnsFor: (user: string) =>
      provider.turns.filter((turn) => turn.user === user && turn.tools.length > 0),
  };
}

const settled = (status: readonly Partial<TuiStatus>[]): number =>
  status.filter((next) => next.settledTurn === true).length;

const WAIT_LINE =
  "Waiting for MCP servers to answer. The chat opens within 5s, with or without them.";

describe("chat startup with MCP servers that do not answer", () => {
  it("opens with the default time limits, names every server that is down, and runs the message typed before it was ready", async () => {
    const chat = await launch([
      silentServer("silent"),
      await hungHttpServer("hung-http"),
      { name: "missing", command: "no-such-omega-mcp-binary", trusted: true },
      stdioServer("healthy"),
    ]);
    chat.live.submit("typed early");
    await chat.started;
    expect(chat.live.hasStartupFailure?.()).toBe(false);
    expect(chat.text().split("\n")).toContain(WAIT_LINE);
    expect(chat.text().indexOf(WAIT_LINE)).toBeLessThan(chat.text().indexOf("is still connecting"));
    expect(chat.text()).toContain("'silent' is still connecting");
    expect(chat.text()).toContain("'hung-http' is still connecting");
    expect(chat.text()).toMatch(/missing.*(not found|unavailable|failed|install)/iu);
    expect(chat.text()).toContain("+ 1 tool from MCP server 'healthy'");
    await vi.waitFor(() => expect(settled(chat.status)).toBe(1), { timeout: 20_000 });
    expect(chat.turnsFor("typed early")).toHaveLength(1);
    expect(chat.turnsFor("typed early")[0]!.tools).toContain("healthy_ping");
    expect(chat.returned).toEqual([]);
  }, 60_000);

  it("says it is waiting only when the wait is long, and never in a headless run", async () => {
    const quick = await launch([{ name: "missing", command: "no-such-omega-mcp-binary" }]);
    await quick.started;
    expect(quick.text()).toContain("missing");
    expect(quick.text()).not.toContain("Waiting for MCP servers");
    await controller?.shutdown?.();
    const headless = await launch([stdioServer("slow", 2_000)], { headless: true });
    await headless.started;
    expect(headless.text()).toContain("+ 1 tool from MCP server 'slow'");
    expect(headless.text()).not.toContain("Waiting for MCP servers");
  }, 60_000);

  it("never counts the MCP wait against the startup deadline, even when the wait is the longer of the two", async () => {
    const chat = await launch([silentServer("silent")], {
      startupTimeoutMs: 5_000,
      mcpStartupWaitMs: 6_000,
    });
    chat.live.submit("typed early");
    await chat.started;
    expect(chat.text()).not.toContain("startup timed out");
    expect(chat.live.hasStartupFailure?.()).toBe(false);
    await vi.waitFor(() => expect(chat.turnsFor("typed early")).toHaveLength(1), {
      timeout: 20_000,
    });
  }, 60_000);

  it("adds a slow server's tools to the open chat, and says when a server that was still connecting fails", async () => {
    const chat = await launch([stdioServer("slow", 3_000), stdioServer("dying", 3_000, true)], {
      mcpStartupWaitMs: 200,
    });
    await chat.started;
    expect(chat.text()).toContain("'slow' is still connecting");
    expect(chat.text()).toContain("'dying' is still connecting");
    await vi.waitFor(() => expect(chat.text()).toContain("+ 1 tool from MCP server 'slow'"), {
      timeout: 20_000,
    });
    await vi.waitFor(() => expect(chat.text()).toMatch(/⚠[^\n]*dying/u), { timeout: 20_000 });
    chat.live.submit("use it");
    await vi.waitFor(() => expect(chat.turnsFor("use it")).toHaveLength(1), { timeout: 20_000 });
    expect(chat.turnsFor("use it")[0]!.tools).toContain("slow_ping");
  }, 60_000);

  it("does not add a server that was disabled while it was still connecting", async () => {
    const chat = await launch([stdioServer("slow", 2_500)], { mcpStartupWaitMs: 200 });
    await chat.started;
    expect((await tuiMcpToggleOf(chat.live)!("slow", false)).ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(chat.text()).not.toContain("+ 1 tool from MCP server 'slow'");
    chat.live.submit("use it");
    await vi.waitFor(() => expect(chat.turnsFor("use it")).toHaveLength(1), { timeout: 20_000 });
    expect(chat.turnsFor("use it")[0]!.tools).not.toContain("slow_ping");
  }, 60_000);

  it("waits for a slow server in a headless run, where no later turn could use it", async () => {
    const chat = await launch([stdioServer("slow", 6_000)], {
      headless: true,
      startupTimeoutMs: 5_000,
    });
    await chat.started;
    expect(chat.text()).toContain("+ 1 tool from MCP server 'slow'");
  }, 60_000);
});

describe("a chat startup that fails keeps what the user typed", () => {
  const failures: readonly {
    readonly name: string;
    readonly says: string;
    readonly run?: () => Promise<never>;
    readonly options: Partial<LiveControllerOptions>;
  }[] = [
    {
      name: "a step that never ends",
      says: "startup timed out",
      run: () => new Promise<never>(() => {}),
      options: { startupTimeoutMs: 4_000 },
    },
    {
      name: "a step that throws",
      says: "never finished starting",
      run: () => Promise.reject(new Error("the session store broke")),
      options: {},
    },
    {
      name: "a backend that is refused",
      says: "vertex could not start",
      options: { args: ["--backend", "vertex"] },
    },
  ];

  it.each(failures)(
    "$name: the queued and the held message go back to the composer in full",
    async ({ says, run, options }) => {
      sessionStep.run = run;
      const refused = options.args !== undefined;
      const chat = await launch([], {
        ...options,
        ...(refused
          ? {
              io: {
                memory: new InMemoryMemoryStore(),
                workspace: root,
                env: { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home },
              },
            }
          : {}),
      });
      tuiTurnQueueOf(chat.live)!.add("queued first");
      chat.live.submit(LONG_MESSAGE);
      chat.live.dispatchSlash?.("/status");
      await vi.waitFor(() => expect(chat.live.hasStartupFailure?.()).toBe(true), {
        timeout: 20_000,
      });
      chat.live.submit("sent afterwards");
      expect(chat.text()).toContain(says);
      expect(chat.returned).toEqual([["queued first", LONG_MESSAGE]]);
      expect(chat.text()).toContain("back in the input box");
      expect(chat.text()).toContain("“/status”");
      expect(tuiTurnQueueOf(chat.live)!.size()).toBe(0);
      if (!refused) {
        // Only a restart helps here, and a refused retry must not lose or repeat the text either.
        expect(await chat.live.retryStart!()).toMatchObject({
          ok: false,
          reason: expect.stringContaining("omega chat"),
        });
        expect(chat.returned).toHaveLength(1);
      }
      expect(chat.provider.turns).toEqual([]);
    },
    60_000,
  );

  it("prints the whole text when the surface has no composer to return it to", async () => {
    sessionStep.run = () => Promise.reject(new Error("the session store broke"));
    const chat = await launch([], {}, false);
    chat.live.submit(LONG_MESSAGE);
    await chat.started;
    expect(chat.text()).toContain(LONG_MESSAGE);
  }, 60_000);
});
