import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { McpHttpClient, type JsonObject } from "@omega/core";
import { mcpServeCommand } from "./mcp-serve-command.js";

/**
 * `omega mcp serve --spec <file>`: an agent spec served to MCP clients as one tool, over stdio and
 * Streamable HTTP, with the echo model (no key, no network).
 */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function specFile(overrides: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-serve-"));
  dirs.push(dir);
  const file = path.join(dir, "agent.json");
  await writeFile(file, JSON.stringify({
    id: "helper",
    name: "Helper",
    description: "Answers questions about the project.",
    instructions: "Answer in one sentence.",
    model: "echo",
    ...overrides
  }));
  return file;
}

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let waited = 0; waited < 10_000; waited += 10) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

describe("omega mcp serve", () => {
  it("serves the agent as one tool over Streamable HTTP until stopped", async () => {
    const spec = await specFile();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const stop = new AbortController();
    const exit = mcpServeCommand(["--spec", spec, "--http", "--port", "0"], {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      signal: stop.signal
    });
    const url = await until(() => /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(stdout.join(""))?.[0]);
    const client = new McpHttpClient({ url, requestTimeoutMs: 10_000 });

    const tools = await client.listTools();
    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([["ask_helper", "Answers questions about the project."]]);
    expect(await client.callTool("ask_helper", { input: "What is Omega?" })).toEqual({
      content: [{ type: "text", text: "Echo: What is Omega?" }],
      isError: false
    });
    const invalid = await client.callTool("ask_helper", {});
    expect(invalid.isError).toBe(true);

    stop.abort();
    expect(await exit).toBe(0);
    expect(stdout.join("")).toBe(`Serving ask_helper (agent helper) at ${url}. Stop with Ctrl-C.\n`);
    expect(stderr.join("")).toContain("model: echo");
  });

  it("serves over stdio, one JSON-RPC message per line, and exits when the input ends", async () => {
    const spec = await specFile();
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: JsonObject[] = [];
    let buffer = "";
    output.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      lines.push(...parts.filter(Boolean).map((line) => JSON.parse(line) as JsonObject));
    });
    const stderr: string[] = [];
    const exit = mcpServeCommand(["--spec", spec, "--tool-name", "helper"], {
      stdin: input,
      stdoutStream: output,
      stderr: (text) => stderr.push(text)
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "helper", arguments: { input: "ping" } } })}\n`);
    const call = await until(() => lines.find((line) => line.id === 3));
    input.end();
    expect(await exit).toBe(0);

    const cliPkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const initResult = lines.find((line) => line.id === 1)?.result as JsonObject | undefined;
    const serverInfo = initResult?.serverInfo as JsonObject | undefined;
    expect(initResult).toMatchObject({
      serverInfo: { name: "helper", version: cliPkg.version }
    });
    expect(serverInfo?.version).not.toBe("0.0.1");
    expect(serverInfo?.version).not.toBe("0.1.0");
    expect(((lines.find((line) => line.id === 2)?.result as JsonObject).tools as JsonObject[]).map((tool) => tool.name)).toEqual(["helper"]);
    expect(call.result).toEqual({ content: [{ type: "text", text: "Echo: ping" }], isError: false });
    expect(stderr.join("")).toContain("serving helper (agent helper) on stdio");
  });

  it("explains a spec it cannot read, refuses unknown flags, and prints its usage", async () => {
    const stderr: string[] = [];
    const stdout: string[] = [];
    const io = { stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
    expect(await mcpServeCommand(["--spec", "/nonexistent/agent.json"], io)).toBe(1);
    expect(stderr.join("")).toContain("omega mcp serve: cannot read the agent spec /nonexistent/agent.json");
    expect(await mcpServeCommand(["--spec", "x.json", "--stdio-only"], io)).toBe(2);
    // By its position only, `serve` being argument 1 (lead ruling 410 Q2); it printed "unknown flag --stdio-only".
    expect(stderr.join("")).toContain("omega mcp serve: an unrecognised option (argument 4).\nusage: omega mcp serve --spec <file>");
    expect(stderr.join("")).not.toContain("stdio-only");
    expect(await mcpServeCommand(["--http", "--port", "http"], io)).toBe(2);
    expect(stderr.join("")).toContain("--port takes a number from 0 to 65535");
    expect(await mcpServeCommand(["--help"], io)).toBe(0);
    expect(stdout.join("")).toContain("omega mcp serve --spec <file>");
  });

  it("refuses to start an agent it cannot run: a model with no provider, or a tool that is not registered", async () => {
    // A desktop client hides standard error, so a server whose only tool always fails would look connected.
    const start = async (spec: string) => {
      const input = new PassThrough();
      const output = new PassThrough();
      const written: string[] = [];
      output.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
      const stderr: string[] = [];
      input.end(); // without the check, the server would start, read the empty input and exit 0
      const code = await mcpServeCommand(["--spec", spec], { stdin: input, stdoutStream: output, stderr: (text) => stderr.push(text) });
      return { code, stderr: stderr.join(""), written: written.join("") };
    };

    // The model id and the message are the ones docs/public-docs/integrations/tools/mcp-server.md shows.
    const gpt = await start(await specFile({ model: "openai:gpt-4o-mini" }));
    expect(gpt).toEqual({
      code: 1,
      stderr: "omega mcp serve: no provider for model openai:gpt-4o-mini; pass --backend <vendor> [--model <id>].\n",
      written: ""
    });

    const tool = await start(await specFile({ tools: ["search_web"] }));
    expect(tool).toEqual({
      code: 1,
      stderr: "omega mcp serve: the agent cannot run: $.tools[0]: No tool is registered for 'search_web'.\n",
      written: ""
    });
  });

  it("refuses --model without --backend instead of ignoring it", async () => {
    // Without --backend only the spec's model runs, so a client entry with --model alone would
    // silently serve the echo model the user meant to replace.
    const stderr: string[] = [];
    const written: string[] = [];
    const output = new PassThrough();
    output.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
    const input = new PassThrough();
    input.end();
    const code = await mcpServeCommand(["--spec", await specFile(), "--model", "gpt-4o"], {
      stdin: input,
      stdoutStream: output,
      stderr: (text) => stderr.push(text)
    });
    expect({ code, stderr: stderr.join(""), written: written.join("") }).toEqual({
      code: 2,
      stderr: expect.stringMatching(/^omega mcp serve: --model needs --backend <vendor>; without --backend the spec's model runs\.\nusage: omega mcp serve [^\n]*\[--backend <vendor> \[--model <model>\] \[--max-output-tokens <n>\]\] /),
      written: ""
    });
  });

  it("names the CLI flag, not the library option, when --host is reachable from other machines without a token", async () => {
    const spec = await specFile();
    const stderr: string[] = [];
    const io = { stdout: () => undefined, stderr: (text: string) => stderr.push(text) };
    expect(await mcpServeCommand(["--spec", spec, "--http", "--port", "0", "--host", "0.0.0.0"], io)).toBe(1);
    expect(stderr.join("")).toContain("omega mcp serve: --host 0.0.0.0 is reachable from other machines; pass --auth-token-env <VAR> (a variable that holds a secret; clients send it as Authorization: Bearer <secret>).\n");
    expect(stderr.join("")).not.toContain("authToken");
  });
});
