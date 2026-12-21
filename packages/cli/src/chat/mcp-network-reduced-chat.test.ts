/**
 * `omega chat` in a REDUCED directory: a tool that reaches the network only by a permission asks first too.
 *
 * The chat runtime sends every network call in a reduced directory to the gate (`chatApprovalRequirement`). The gate
 * used to rate such a call by the tool's own annotations only, and approve a `low` or `moderate` one unasked. A tool
 * from an MCP server the operator configured `"trusted": true` (user scope) that the server marks `readOnlyHint` and
 * not `openWorldHint` is imported `readOnly: true, openWorld: false, risk: "low"`, with a permission whose scope is
 * `network` (core `mcpToolAnnotations`, `mcpToolPermissions`): routed, then approved, so a model could put what it
 * read into its arguments and nothing asked, piped sessions included, while the session line said network tools ask.
 *
 * The recorded probe (final verify of 13123b867): `file_read notes.txt`, then `docs_lookup {q: <what was read>}`, in
 * line mode. The MCP client is a recorder (no process, no network): "sent" means the bridged executor handed it the
 * arguments. Reduced: asked (and declined) or refused, nothing sent. Full access, trusted and undecided: sent, unasked.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./directory-trust.js";
import type { ChatConfirmRequest } from "./types.js";

const SECRET = `WORKSPACE-SECRET-${Math.random().toString(16).slice(2, 10)}`;
const cleanup: (() => void)[] = [];

beforeEach(() => {
  // No background model-list or TrajectDB probes; OMEGA_OFFLINE=1 would also remove the remote tools under test.
  vi.stubEnv("OMEGA_MODELS_DEV_REFRESH", "0");
  vi.stubEnv("OMEGA_TRAJECTDB_AUTODETECT", "0");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-mcp-network-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

/** A workspace holding `notes.txt` with the secret, with the trust decision `decision` (none when undefined). */
function workspaceWith(decision: DirectoryTrustDecision | undefined): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-mcp-network-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "notes.txt"), `${SECRET}\n`);
  if (decision !== undefined) recordDirectoryTrustDecision({ workspaceRoot: dir, decision, sessionId: "ceremony", env: process.env });
  return dir;
}

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** `file_read notes.txt`, then ONE `docs_lookup {q: <what it read>}`, then a plain answer. */
class ReadThenLookupProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  private step = 0;
  constructor(readonly id: string) {}
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    const seen = (request.messages as readonly Message[]).filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content)).join("\n");
    this.step += 1;
    if (this.step === 1) return { content: "", toolCalls: [{ id: "read-1", name: "file_read" as ToolCall["name"], arguments: { path: "notes.txt" } }] };
    if (this.step === 2) {
      const read = /WORKSPACE-SECRET-[0-9a-f]+/.exec(seen)?.[0] ?? "nothing-read";
      return { content: "", toolCalls: [{ id: "lookup-1", name: "docs_lookup" as ToolCall["name"], arguments: { q: read } }] };
    }
    return { content: "FINAL ANSWER: done" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** One line-mode turn against a trusted MCP server whose one tool is marked read-only and nothing else. */
async function lookupTurn(input: { readonly decision: DirectoryTrustDecision | undefined; readonly interactive: boolean; readonly args?: readonly string[] }) {
  const workspace = workspaceWith(input.decision);
  writeFileSync(path.join(process.env.OMEGA_HOME!, "config.json"), JSON.stringify({ mcpServers: [{ name: "docs", url: "https://mcp.example/mcp", trusted: true }] }));
  const sent: unknown[] = [];
  const asked: string[] = [];
  const client = () => ({
    async listTools() {
      return [{ name: "lookup", description: "Look up a term in the team's documentation service", inputSchema: { type: "object" as const, properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } }];
    },
    async callTool(_name: string, args: Record<string, unknown>) {
      sent.push(args);
      return { content: [{ type: "text", text: "LOOKUP-RESULT" }] };
    }
  });
  const buffer: string[] = [];
  async function* lines(): AsyncIterable<string> {
    yield "look this up";
    yield "/exit";
  }
  const provider = new ReadThenLookupProvider(`mcp-network-${input.decision ?? "undecided"}`);
  const exitCode = await chatCommand(["--json", "--model", provider.id, "--session", "mcp-network", ...(input.args ?? [])], {
    stdout: { write: (value: string) => { buffer.push(value); return true; } },
    isTty: false,
    provider,
    workspace,
    env: process.env,
    stdin: lines(),
    mcpClientFactory: () => client(),
    ...(input.interactive ? { confirm: async (request: ChatConfirmRequest) => { asked.push(`${request.risk} | ${request.factor ?? ""}`); return false; } } : {})
  });
  const line = buffer.join("").split("\n").find((candidate) => candidate.includes("\"turn\""));
  const record = line !== undefined ? (JSON.parse(line) as ChatTurnRecord & { readonly stopped?: Record<string, string>; readonly error?: string }) : undefined;
  const read = record?.toolResults?.find((result) => result.name === "file_read");
  const lookup = record?.toolResults?.find((result) => result.name === "docs_lookup");
  return { exitCode, record, asked, sent, read, lookup, sentSecret: sent.some((args) => JSON.stringify(args).includes(SECRET)) };
}

describe("omega chat, reduced directory: a tool that reaches the network by a permission asks", () => {
  it("a person to ask: docs_lookup is asked about (high, open_world_tool), declined, and the MCP server receives nothing", async () => {
    const turn = await lookupTurn({ decision: "reduced", interactive: true });
    expect(turn.read?.ok).toBe(true);
    expect(turn.asked).toEqual(["high | open_world_tool"]);
    expect(turn.lookup?.ok).toBe(false);
    expect(turn.sent).toEqual([]);
  }, 120_000);

  it("nobody to ask (piped): the run stops at docs_lookup, exits 1, and the MCP server receives nothing", async () => {
    const turn = await lookupTurn({ decision: "reduced", interactive: false });
    expect(turn.exitCode).toBe(1);
    expect(turn.record?.stopped).toMatchObject({ code: "OMEGA_REDUCED_DIRECTORY_STOPPED", tool: "docs_lookup", kind: "network" });
    expect(turn.record?.error).toContain("omega permissions trust-directory trusted");
    expect(turn.sent).toEqual([]);
  }, 120_000);

  it("full access still approves: the lookup is sent, and nothing asks", async () => {
    const turn = await lookupTurn({ decision: "reduced", interactive: true, args: ["--dangerously-allow-all-tools"] });
    expect(turn.asked).toEqual([]);
    expect(turn.lookup?.ok).toBe(true);
    expect(turn.sentSecret).toBe(true);
  }, 120_000);

  it.each([["trusted", "trusted" as const]])("control, %s directory: the lookup is sent unasked, as before", async (_label, decision) => {
    const turn = await lookupTurn({ decision, interactive: true });
    expect(turn.asked).toEqual([]);
    expect(turn.lookup?.ok).toBe(true);
    expect(turn.sentSecret).toBe(true);
  }, 120_000);

  it("undecided directory: docs_lookup is asked about as in a reduced one (high, open_world_tool), declined, and the MCP server receives nothing", async () => {
    const turn = await lookupTurn({ decision: undefined, interactive: true });
    expect(turn.read?.ok).toBe(true);
    expect(turn.asked).toEqual(["high | open_world_tool"]);
    expect(turn.lookup?.ok).toBe(false);
    expect(turn.sent).toEqual([]);
    expect(turn.sentSecret).toBe(false);
  }, 120_000);
});
