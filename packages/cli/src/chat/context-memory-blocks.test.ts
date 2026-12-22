// (b): chat `/context` lists the project's memory blocks. The default text view and `/context --json`
// show each block of the chat's project with its version, size and content, and say whether the chat sends it to
// the model. A store without `listBlocks` says so; a direct ContextSlashCommandsInput with no `listMemoryBlocks`
// prints the same bytes it printed before this change.
// moved (vii) and (viii) to the approved behaviour: "RL 11-29 18:3xZ, option (a): omega chat sends the
// project's memory blocks to the model each turn (bounded, capped, fenced, opt-out --no-memory-blocks)". Paired RED:
// the per-turn send cells in memory-blocks-turn.test.ts. The opt-out cell below keeps the inPrompt false reading.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  LocalSandbox,
  type MemoryBlock,
  type MemoryStore,
  type ModelProvider,
  type ModelResponse,
} from "@omega/core";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => {},
    lockAgentInput: () => {},
    unlockAgentInput: () => {},
    isAgentInputLocked: () => false,
  }),
  createBrowserToolsForProvider: () => [],
  createOmegaBrowserTools: () => [],
}));

import { chatCommand } from "../chat-command.js";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import type { ChatPinnedContext } from "./context-files.js";
import { createContextSlashCommands } from "./context-surface.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { renderContextSnapshotText, type ChatContextSnapshot } from "./status-formatters.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class IdleProvider implements ModelProvider {
  readonly id = "fixture-idle";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "unused" };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function runChat(
  memory: MemoryStore,
  commands: readonly string[],
  options: { readonly args?: readonly string[]; readonly config?: Record<string, unknown> } = {},
): Promise<string> {
  const home = tempDir("omega-ome70-home-");
  const workspace = tempDir("omega-ome70-ws-");
  if (options.config !== undefined)
    writeFileSync(path.join(home, "config.json"), JSON.stringify(options.config));
  let output = "";
  await chatCommand(
    [
      "--model",
      "fixture-idle",
      "--session",
      "ome70-context",
      "--project",
      "dana",
      ...(options.args ?? []),
    ],
    {
      stdout: { write: (value: string) => ((output += value), true) },
      isTty: false,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      provider: new IdleProvider(),
      workspace,
      memory,
      sessionStore: new InMemoryDurableRunStore(),
      stdin: lines([...commands, "/exit"]),
      confirm: async () => true,
    },
  );
  return output;
}

async function danaStore(): Promise<{
  readonly store: FileMemoryStore;
  readonly goal: MemoryBlock;
}> {
  const dir = tempDir("omega-ome70-store-");
  const store = new FileMemoryStore(path.join(dir, "memory.json"));
  const goal = await store.createBlock({
    label: "goal",
    content: "ship the demo",
    scope: "workspace",
    workspaceId: "dana",
    limit: 48,
  });
  await store.createBlock({
    label: "other-goal",
    content: "an unrelated plan",
    scope: "workspace",
    workspaceId: "orbit",
    limit: 48,
  });
  return { store, goal };
}

/** A MemoryStore with the four base methods and no block API. */
function storeWithoutBlocks(): MemoryStore {
  return {
    put: async () => {
      throw new Error("synthetic store: put is not used here");
    },
    search: async () => [],
    list: async () => [],
    delete: async () => false,
  };
}

function contextJsonLine(output: string): Record<string, unknown> {
  const line = output.split("\n").find((candidate) => candidate.startsWith('{"context"'));
  expect(line).toBeDefined();
  return JSON.parse(line!) as Record<string, unknown>;
}

describe("(b): chat /context lists the project's memory blocks", () => {
  it("(vii) the text view lists the project's workspace block and omits another workspace's block", async () => {
    const { store } = await danaStore();
    const output = await runChat(store, ["/context"]);
    expect(output).toMatch(
      /\n    pinned context   : 0 item\(s\)\n    memory blocks    : 1 for project dana · sent to the model each turn \(goal, 13\/48 chars\) · cap 1000 tokens per turn, ~\d+ used\n/u,
    );
    expect(output).toMatch(
      /\n      workspace\/goal v1 13\/48 chars · ~\d+ tokens · sent to the model each turn  ship the demo\n/u,
    );
    expect(output).not.toContain("omega chat pins no blocks");
    expect(output).not.toContain("other-goal");
    expect(output).not.toContain("an unrelated plan");
  }, 60_000);

  it("(viii) /context --json carries memoryBlocks beside context, each with inPrompt true and its tokens", async () => {
    const { store, goal } = await danaStore();
    const output = await runChat(store, ["/context --json"]);
    const parsed = contextJsonLine(output);
    expect(Object.keys(parsed)).toEqual(["context", "memoryBlocks"]);
    expect(parsed.memoryBlocks).toEqual([
      {
        id: goal.id,
        scope: "workspace",
        label: "goal",
        version: 1,
        chars: 13,
        limit: 48,
        content: "ship the demo",
        inPrompt: true,
        tokens: expect.any(Number),
      },
    ]);
  }, 60_000);

  it('(viii) opt-out: with --no-memory-blocks or "memoryBlocks": false, /context --json reads inPrompt false', async () => {
    for (const options of [
      { args: ["--no-memory-blocks"] },
      { config: { chat: { memoryBlocks: false } } },
    ]) {
      const { store, goal } = await danaStore();
      const output = await runChat(store, ["/context", "/context --json"], options);
      expect(output).toContain(
        '    memory blocks    : 1 for project dana · not sent to the model (turned off by --no-memory-blocks or "memoryBlocks": false)\n',
      );
      const parsed = contextJsonLine(output);
      expect(Object.keys(parsed)).toEqual(["context", "memoryBlocks"]);
      expect(parsed.memoryBlocks).toEqual([
        {
          id: goal.id,
          scope: "workspace",
          label: "goal",
          version: 1,
          chars: 13,
          limit: 48,
          content: "ship the demo",
          inPrompt: false,
          tokens: expect.any(Number),
        },
      ]);
      expect(output).not.toContain("other-goal");
    }
  }, 120_000);

  it("(ix) a memory store without listBlocks prints that its blocks are not readable", async () => {
    const output = await runChat(storeWithoutBlocks(), ["/context", "/context --json"]);
    expect(output).toContain(
      "    pinned context   : 0 item(s)\n    memory blocks    : not readable from this store\n",
    );
    const parsed = contextJsonLine(output);
    expect(Object.keys(parsed)).toEqual(["context", "memoryBlocks"]);
    expect(parsed.memoryBlocks).toBeNull();
  }, 60_000);

  it("a project with 0 blocks points at omega memory block create", async () => {
    const dir = tempDir("omega-ome70-store-");
    const store = new FileMemoryStore(path.join(dir, "memory.json"));
    await store.createBlock({
      label: "goal",
      content: "an unrelated plan",
      scope: "workspace",
      workspaceId: "orbit",
      limit: 48,
    });
    const output = await runChat(store, ["/context", "/context --json"]);
    expect(output).toContain(
      "    memory blocks    : 0 for project dana · create one with omega memory block create\n",
    );
    expect(output).not.toContain("an unrelated plan");
    expect(contextJsonLine(output).memoryBlocks).toEqual([]);
  }, 60_000);

  it("a block line prints content on one line with control chars escaped, and a block with no limit prints its chars alone", async () => {
    const root = tempDir("omega-ome70-direct-");
    const blocks: MemoryBlock[] = [
      syntheticBlock({
        id: "block-a",
        label: "notes",
        content: "line one\nline two\tend\u0007\u009b",
        limit: 64,
        version: 3,
      }),
      syntheticBlock({ id: "block-b", label: "plain", content: "no cap here", version: 1 }),
    ];
    const text = await runDirect(root, { listMemoryBlocks: async () => blocks }, "/context");
    expect(text).toContain(
      "    memory blocks    : 2 for project project-1 · not sent to the model (omega chat pins no blocks)\n",
    );
    expect(text).toContain(
      "\n      workspace/notes v3 23/64 chars  line one\\nline two\\tend\\u0007\\u009b\n",
    );
    expect(text).toContain("\n      workspace/plain v1 11 chars  no cap here\n");
    const json = JSON.parse(
      await runDirect(root, { listMemoryBlocks: async () => blocks }, "/context --json"),
    ) as Record<string, unknown>;
    expect(json.memoryBlocks).toEqual([
      {
        id: "block-a",
        scope: "workspace",
        label: "notes",
        version: 3,
        chars: 23,
        limit: 64,
        content: "line one\nline two\tend\u0007\u009b",
        inPrompt: false,
      },
      {
        id: "block-b",
        scope: "workspace",
        label: "plain",
        version: 1,
        chars: 11,
        content: "no cap here",
        inPrompt: false,
      },
    ]);
  });

  it("(x) with no listMemoryBlocks input, /context text and --json print the base bytes", async () => {
    const root = tempDir("omega-ome70-direct-");
    const snapshot = fixtureSnapshot(root);
    const text = await runDirect(root, {}, "/context");
    expect(text).toBe(`${renderContextSnapshotText(snapshot)}\n`);
    expect(text).not.toContain("memory blocks");
    const json = await runDirect(root, {}, "/context --json");
    expect(json).toBe(`${JSON.stringify({ context: snapshot })}\n`);
    expect(Object.keys(JSON.parse(json) as Record<string, unknown>)).toEqual(["context"]);
  });
});

async function runDirect(
  root: string,
  extra: { readonly listMemoryBlocks?: () => Promise<readonly MemoryBlock[] | undefined> },
  line: string,
): Promise<string> {
  const buffer: string[] = [];
  const pinnedContexts: ChatPinnedContext[] = [];
  const commands = createContextSlashCommands<{ pendingTurnInput: string | undefined }>({
    io: { stdout: { write: (value: string) => (buffer.push(value), true) } },
    json: false,
    sandbox: new LocalSandbox(chatSandboxPolicy(root)),
    pinnedContexts,
    getSnapshot: () => fixtureSnapshot(root),
    getLatestAssistantMessage: () => "assistant reply",
    ...extra,
  });
  const registry = new ChatSlashRegistry<{ pendingTurnInput: string | undefined }>().registerAll(
    commands,
  );
  await registry.dispatch(line, { pendingTurnInput: undefined });
  return buffer.join("");
}

function syntheticBlock(input: {
  readonly id: string;
  readonly label: string;
  readonly content: string;
  readonly version: number;
  readonly limit?: number;
}): MemoryBlock {
  return {
    id: input.id,
    label: input.label,
    content: input.content,
    scope: "workspace",
    workspaceId: "project-1",
    agentIds: [],
    tags: [],
    readOnly: false,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    version: input.version,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function fixtureSnapshot(root: string): ChatContextSnapshot {
  return {
    protocol: "omega-chat-context/v0",
    sessionId: "session-1",
    projectId: "project-1",
    workspace: root,
    model: "fixture",
    provider: "fixture",
    historyMessages: 0,
    userTurns: 0,
    assistantTurns: 0,
    pinnedContexts: [],
    sourceRefs: [],
    budget: {
      historyMessages: 0,
      historyChars: 0,
      estimatedHistoryTokens: 0,
      pinnedContexts: 0,
      sourceRefs: 0,
      toolDefinitions: 0,
      backgroundTasks: 0,
      omittedItems: 0,
      snapshotPreviewChars: 0,
      hardLimits: { pinnedFileMaxLines: 400, pinnedDirectoryMaxEntries: 60 },
    },
    omitted: [],
    contextPack: {
      protocol: "omega-chat-context-pack/v0",
      status: "needs-context",
      repairLinks: [],
      next: "/add <path>",
    },
    tools: { total: 0, mcp: 0, readOnly: 0 },
    backgroundTasks: [],
    operator: {
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined,
    },
  };
}
