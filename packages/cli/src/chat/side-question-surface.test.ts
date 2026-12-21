import { describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryMemoryStore,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ToolDefinition,
} from "@omega/core";
import { chatMemoryPolicy } from "./agent-runtime.js";
import {
  createSideQuestionSlashCommand,
  runSideQuestionTurn,
  SIDE_ANSWER_MARK,
  SIDE_QUESTION_INSTRUCTIONS,
  sideQuestionAgentSpec,
  sideQuestionReadOnlyToolNames,
  type SideQuestionRequest,
} from "./side-question-surface.js";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

function fixtureTool(name: string, annotations?: ToolDefinition["annotations"]): ToolDefinition {
  return {
    name,
    description: `${name} fixture`,
    inputSchema: { type: "object", properties: {} },
    ...(annotations !== undefined ? { annotations } : {}),
    execute: async () => ({ content: `${name} ran` }),
  } as ToolDefinition;
}

const TOOLS: readonly ToolDefinition[] = [
  fixtureTool("read_notes", { readOnly: true }),
  fixtureTool("write_notes", { readOnly: false }),
  fixtureTool("wipe_notes", { readOnly: true, destructive: true }),
  fixtureTool("mcp_lookup", { readOnly: true }),
  fixtureTool("unannotated"),
];
const MCP_TOOL_NAMES: ReadonlySet<string> = new Set(["mcp_lookup"]);

describe("side question tools and spec", () => {
  it("offers only tools that declare readOnly themselves, are not destructive, and are not MCP tools", () => {
    expect(sideQuestionReadOnlyToolNames(TOOLS, MCP_TOOL_NAMES)).toEqual(["read_notes"]);
  });

  it("runs the chat agent with side instructions, the read-only tools, no handoffs and no memory writes", () => {
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      model: "fixture",
      instructions: "Be helpful.",
      toolAccess: "all",
      handoffs: ["researcher"],
      memory: chatMemoryPolicy("off"),
    } as AgentSpec;
    const spec = sideQuestionAgentSpec(agent, ["read_notes"]);
    expect(spec).not.toHaveProperty("toolAccess");
    expect(spec.tools).toEqual(["read_notes"]);
    expect(spec.handoffs).toEqual([]);
    expect(spec.instructions).toBe(`Be helpful.\n\n${SIDE_QUESTION_INSTRUCTIONS}`);
    expect(spec.memory).toMatchObject({
      enabled: true,
      writeUserMessages: false,
      writeAssistantMessages: false,
      proceduralLearning: false,
    });
    expect(agent.memory).toMatchObject({ writeUserMessages: true, writeAssistantMessages: true });
  });
});

describe("/btw <question>", () => {
  function harness(run: (request: SideQuestionRequest) => Promise<{ text: string }>, json = false) {
    const out = capture();
    const history: Message[] = [
      { role: "user", content: "refactor the parser" },
      { role: "assistant", content: "Done: the parser now has two stages." },
    ];
    const command = createSideQuestionSlashCommand({
      io: { stdout: out.stdout },
      json,
      getHistory: () => history,
      getTools: () => TOOLS,
      mcpToolNames: MCP_TOOL_NAMES,
      runSideQuestion: run,
    });
    return { out, history, run: (line: string) => command.run(line, undefined as never) };
  }

  it("prints usage and points to /side when no question is given, without a model call", async () => {
    let calls = 0;
    const h = harness(async () => {
      calls += 1;
      return { text: "" };
    });
    await h.run("/btw");
    expect(calls).toBe(0);
    expect(h.out.text()).toContain("Usage: /btw <question>");
    expect(h.out.text()).toContain(
      "To add an instruction carried into future turns, use /side <note>.",
    );

    const json = harness(async () => {
      calls += 1;
      return { text: "" };
    });
    await json.run("/btw --json");
    expect(calls).toBe(0);
    expect(JSON.parse(json.out.text())).toEqual({
      commandError: expect.objectContaining({
        token: "/btw",
        reason: "missing-arguments",
        next: { sideNote: "/side <note>", help: "/help btw" },
      }),
    });
  });

  it("answers from a copy of the history with read-only tools, marks the answer, and leaves the history alone", async () => {
    const requests: SideQuestionRequest[] = [];
    const h = harness(async (request) => {
      requests.push(request);
      (request.history as Message[]).push({ role: "user", content: "a write to the copy" });
      return { text: "It splits tokens first." };
    });
    const before = structuredClone(h.history);
    await h.run("/btw what does the first stage do?");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      question: "what does the first stage do?",
      readOnlyTools: ["read_notes"],
    });
    expect(requests[0]!.history.slice(0, 2)).toEqual(before);
    expect(h.history).toEqual(before);
    expect(h.out.text()).toContain(SIDE_ANSWER_MARK);
    expect(h.out.text()).toContain("It splits tokens first.");
  });

  it("returns a JSON receipt that says the exchange was not added to the history", async () => {
    const h = harness(async () => ({ text: "Two stages." }), true);
    await h.run("/btw how many stages?");
    expect(JSON.parse(h.out.text())).toEqual({
      sideAnswer: expect.objectContaining({
        question: "how many stages?",
        answer: "Two stages.",
        readOnlyTools: ["read_notes"],
        addedToHistory: false,
      }),
    });
  });

  it("reports a failed side turn and changes nothing", async () => {
    const h = harness(async () => {
      throw new Error("provider down");
    });
    const before = structuredClone(h.history);
    await h.run("/btw anything?");
    expect(h.out.text()).toContain("Side question failed: provider down");
    expect(h.history).toEqual(before);
  });

  it("strips terminal escapes from the answer", async () => {
    const h = harness(async () => ({ text: "safe\u001b]0;title\u0007 text" }));
    await h.run("/btw q");
    expect(h.out.text()).not.toContain("\u001b");
  });
});

describe("/btw through a real runtime", () => {
  it("keeps the side question and answer out of the history, the memory and the next main turn", async () => {
    const requests: ModelRequest[] = [];
    const lastUserText = (request: ModelRequest): string => {
      const last = [...request.messages].reverse().find((message) => message.role === "user");
      return last === undefined ? "" : JSON.stringify(last.content);
    };
    const provider: ModelProvider = {
      id: "side-fixture",
      supports: ["text"],
      generate: async (request: ModelRequest) => {
        requests.push(request);
        const asked = lastUserText(request);
        return {
          content: asked.includes("SIDE-QUESTION")
            ? "SIDE-ANSWER about zebra timing"
            : asked.includes("after that")
              ? "Main answer two."
              : "The zebra rollout ships Friday.",
        };
      },
    };
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [...TOOLS] });
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      model: provider.id,
      instructions: "Answer briefly.",
      tools: TOOLS.map((tool) => tool.name),
      memory: chatMemoryPolicy("off"),
    };
    const run = (input: string, history: readonly Message[]) =>
      app.runtime.run(agent, {
        input,
        sessionId: "side-session",
        workspaceId: "side-workspace",
        history: [...history],
      });

    // The main conversation, kept the way the chat keeps it.
    const history: Message[] = [];
    const first = await run("when does the zebra rollout ship?", history);
    history.push(
      { role: "user", content: "when does the zebra rollout ship?" },
      { role: "assistant", content: String(first.content) },
    );
    const historyBefore = structuredClone(history);
    const memoryBefore = (await memory.list()).map((record) => record.content);
    expect(
      memoryBefore.some((content) => content.includes("zebra")),
      "main turns are written to memory",
    ).toBe(true);

    const out = capture();
    const command = createSideQuestionSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getHistory: () => history,
      getTools: () => TOOLS,
      mcpToolNames: MCP_TOOL_NAMES,
      runSideQuestion: (request) =>
        runSideQuestionTurn({
          runtime: app.runtime,
          agent,
          request,
          sessionId: "side-session",
          workspaceId: "side-workspace",
        }),
    });
    await command.run("/btw SIDE-QUESTION is the zebra rollout late?", undefined as never);

    expect(out.text()).toContain(SIDE_ANSWER_MARK);
    expect(out.text()).toContain("SIDE-ANSWER about zebra timing");
    const sideRequests = requests.filter((request) =>
      lastUserText(request).includes("SIDE-QUESTION"),
    );
    expect(sideRequests.length).toBeGreaterThan(0);
    const sideRequest = sideRequests[0]!;
    expect(sideRequest.tools.map((tool) => tool.name)).toEqual(["read_notes"]);
    expect(JSON.stringify(sideRequest.messages)).toContain("The zebra rollout ships Friday.");
    expect(JSON.stringify(sideRequest.messages)).toContain(
      "SIDE-QUESTION is the zebra rollout late?",
    );
    expect(history).toEqual(historyBefore);
    const memoryAfter = (await memory.list()).map((record) => record.content);
    expect(memoryAfter.filter((content) => content.includes("SIDE-"))).toEqual([]);

    const before = requests.length;
    await run("and the zebra rollout after that?", history);
    expect(requests.length).toBeGreaterThan(before);
    const nextMain = JSON.stringify(requests.slice(before).map((request) => request.messages));
    expect(nextMain).toContain("The zebra rollout ships Friday.");
    expect(nextMain).not.toContain("SIDE-QUESTION");
    expect(nextMain).not.toContain("SIDE-ANSWER");
  });
});
