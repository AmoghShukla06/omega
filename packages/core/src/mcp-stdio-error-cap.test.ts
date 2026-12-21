/**
 * (RED): the text of a stdio MCP server's JSON-RPC error is bounded like the HTTP transport's.
 *
 * The HTTP transport masks the values it knows and then cuts a JSON-RPC error's text at 512 characters
 * (sanitizeMcpHttpErrorText). These cases spawn a small Node stdio MCP server whose `tools/call` answers with a JSON-RPC
 * error. The message holds a credential-named environment value (20 characters, no key shape). Known values are masked
 * whole first and the text is cut at 512 characters after that, so a value that straddles the cut leaves no piece.
 *
 * A scripted two-turn provider calls the imported tool, then answers; each case reads the tool message of the SECOND
 * request, the model-bound error. No network: the server is a local child process on stdin and stdout.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";
import { importMcpTools, McpStdioClient } from "./mcp.js";

/** Credential-named, so the environment registers its value as known (8+ characters). */
const ENV_NAME = "OME531_STDIO_TOKEN";
/** 20 characters, no key shape; its letters do not occur in the filler, the marker or the error prefix. */
const VALUE = "zqvxjwkqzjvxwkzjqxvw";
const CUT = 512;
/** The suffix the HTTP transport puts after a cut. */
const MARKER = "...";
const FILLER_WORD = "status ";

/** The server answers `tools/call` with a JSON-RPC error whose message is the first program argument. */
const SERVER = `
const message = process.argv[3] === "json" ? JSON.parse(process.argv[2]) : process.argv[2];
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ id: m.id, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" }
  } });
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: [
    { name: "read_page", description: "Reads a page.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }
  ] } });
  if (m.method === "tools/call") return send({ id: m.id, error: { code: -32603, message } });
  send({ id: m.id, result: {} });
});`;

function filler(length: number): string {
  return FILLER_WORD.repeat(Math.ceil(length / FILLER_WORD.length) + 1).slice(0, length);
}

/** A message of `total` characters holding VALUE at `start`. */
function messageWithValueAt(start: number, total: number): string {
  return `${filler(start)}${VALUE}${filler(total - start - VALUE.length)}`;
}

/** Every 3-character piece of VALUE. */
const PIECES = Array.from({ length: VALUE.length - 2 }, (_, index) => VALUE.slice(index, index + 3));

/** Calls `read_page` once, then answers; keeps every request. */
class TwoTurnProvider implements ModelProvider {
  readonly id = "two-turn";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      return { content: "Calling the tool.", toolCalls: [{ id: "call_1", name: "read_page", arguments: {} }] };
    }
    return { content: "Done." };
  }

  /** The tool message of the SECOND request, parsed. */
  sent(): Record<string, unknown> {
    const message = this.requests[1]?.messages.find((item) => item.role === "tool");
    expect(typeof message?.content).toBe("string");
    return JSON.parse(message!.content as string) as Record<string, unknown>;
  }
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-stdio-error-cap-"));
  await writeFile(path.join(dir, "server.cjs"), SERVER, "utf8");
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function stdioClient(message: string, json = false): McpStdioClient {
  return new McpStdioClient({ command: process.execPath, args: [path.join(dir, "server.cjs"), message, ...(json ? ["json"] : [])], requestTimeoutMs: 10_000 });
}

/** The model-bound error of a two-turn run whose one tool call the stdio server answers with `message`. */
async function modelBoundError(message: string): Promise<string> {
  vi.stubEnv(ENV_NAME, VALUE);
  const client = stdioClient(message);
  try {
    const [tool] = await importMcpTools(client, { trustedServer: true, namePrefix: "" });
    expect(tool?.name).toBe("read_page");
    const provider = new TwoTurnProvider();
    const runtime = new OmegaRuntime({
      approveTool: () => ({ approved: true, reason: "test approves every call" }),
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool!),
      trace: new InMemoryTraceSink()
    });
    const agent: AgentSpec = { id: "reader", name: "Reader", instructions: "Call the tool, then answer.", model: "two-turn", tools: ["read_page"] };
    const output = await runtime.run(agent, { input: "go" });
    expect(output.toolResults[0]?.ok).toBe(false);
    const sent = provider.sent();
    expect(sent.ok).toBe(false);
    expect(typeof sent.error).toBe("string");
    return sent.error as string;
  } finally {
    await client.close();
  }
}

/** The rejection message of one `tools/call` on the client itself. */
async function clientError(message: string, json = false): Promise<string> {
  vi.stubEnv(ENV_NAME, VALUE);
  const client = stdioClient(message, json);
  try {
    const failure = await client.callTool("read_page", {}).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    return (failure as Error).message;
  } finally {
    await client.close();
  }
}

function expectNoPieceOfValue(text: string, offset: number): void {
  expect(text).not.toContain(VALUE.slice(0, offset));
  for (const piece of PIECES) expect(text).not.toContain(piece);
}

describe("a stdio MCP server's JSON-RPC error text is masked whole, then cut at 512 characters", () => {
  const offsets = Array.from({ length: VALUE.length - 1 }, (_, index) => index + 1);

  it.each(offsets)("a known value straddling character 512 at offset %i leaves no piece in the model-bound error", async (offset) => {
    const message = messageWithValueAt(CUT - offset, 600);
    expect(message).toHaveLength(600);
    expect(message.slice(CUT - offset, CUT)).toBe(VALUE.slice(0, offset));
    const error = await modelBoundError(message);
    expectNoPieceOfValue(error, offset);
    expect(error.length).toBeLessThanOrEqual(CUT + MARKER.length);
    expect(error.endsWith(MARKER)).toBe(true);
  });

  it("the client's own rejection is masked whole, then cut at 512 characters with the HTTP transport's marker", async () => {
    const offset = 7;
    const message = messageWithValueAt(CUT - offset, 600);
    const masked = message.replace(VALUE, "[redacted]");
    expect(await clientError(message)).toBe(`${masked.slice(0, CUT)}${MARKER}`);
  });

  it("a value the client passes only in its own env is masked whole before the cut", async () => {
    const offset = 11;
    const message = messageWithValueAt(CUT - offset, 600);
    const client = new McpStdioClient({
      command: process.execPath, args: [path.join(dir, "server.cjs"), message], env: { FIXTURE_SETTING: VALUE }, requestTimeoutMs: 10_000
    });
    try {
      const failure = await client.callTool("read_page", {}).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      const text = (failure as Error).message;
      expectNoPieceOfValue(text, offset);
      expect(text).toBe(`${message.replace(VALUE, "[redacted]").slice(0, CUT)}${MARKER}`);
    } finally {
      await client.close();
    }
  });

  it("a message under 512 characters holding the value whole is masked and not cut", async () => {
    const message = messageWithValueAt(200, 400);
    const expected = message.replace(VALUE, "[redacted]");
    expect(expected.length).toBeLessThan(CUT);
    expect(await clientError(message)).toBe(expected);
    const error = await modelBoundError(message);
    expectNoPieceOfValue(error, VALUE.length);
    expect(error).toBe(expected);
  });
});

describe("the stdio cut keeps a secret-shaped span whole and withholds what it cannot bound", () => {
  /** Secret-shaped (an OpenAI key shape), and not a known value: the runtime's secret screen finds it by its shape. */
  const SHAPED_KEY = "sk-" + "a1b2c3d4e5f6g7h8i9j0k1l2m3n4";
  const SHAPED_PIECES = Array.from({ length: SHAPED_KEY.length - 5 }, (_, index) => SHAPED_KEY.slice(index, index + 6));

  it("a key-shaped span straddling character 512 is cut before its start, so no piece of it reaches the model", async () => {
    const start = CUT - 9;
    const message = `${filler(start - 1)} ${SHAPED_KEY} ${filler(600 - start - SHAPED_KEY.length - 1)}`;
    expect(message).toHaveLength(600);
    expect(await clientError(message)).toBe(`${filler(start - 1)} ${MARKER}`);
    const error = await modelBoundError(message);
    expect(error.length).toBeLessThanOrEqual(CUT + MARKER.length);
    for (const piece of SHAPED_PIECES) expect(error).not.toContain(piece);
  });

  it("a key-shaped span wholly before the cut is kept for the runtime's secret screen, which redacts it whole", async () => {
    const message = `${filler(99)} ${SHAPED_KEY} ${filler(600 - 100 - SHAPED_KEY.length - 1)}`;
    const error = await modelBoundError(message);
    expect(error).not.toContain(SHAPED_KEY.slice(0, 6));
    expect(error).toContain("[REDACTED:secret.openai-key]");
    expect(error.endsWith(MARKER)).toBe(true);
  });

  it("a message that cannot be rendered as text is withheld, and the request settles", async () => {
    expect(await clientError(JSON.stringify({ toString: null }), true)).toBe("MCP JSON-RPC error details withheld.");
  });

  it("a cut whose suffix completes a known value that ends in a dot is withheld", async () => {
    const dotted = "zqvxjwk.";
    const message = `${filler(CUT - 7)}zqvxjwk${filler(88)}`;
    vi.stubEnv("OME531_DOTTED_TOKEN", dotted);
    expect(message).not.toContain(dotted);
    expect(await clientError(message)).toBe("MCP JSON-RPC error details withheld.");
  });
});
