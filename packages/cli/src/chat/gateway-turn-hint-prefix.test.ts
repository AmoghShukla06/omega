import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

describe("omega chat --backend gateway --json prefix caching stability", () => {
  let server: Server;
  let baseUrl = "";
  const requests: Array<{ messages: Array<Record<string, unknown>> }> = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    let call = 0;
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as {
          messages: Array<Record<string, unknown>>;
          stream?: boolean;
          model?: string;
        };
        requests.push({ messages: body.messages });
        call += 1;
        const model = body.model ?? "qwen4-35b";
        const toolCalls =
          call <= 2
            ? [
                {
                  id: `call_${call}`,
                  type: "function",
                  function: { name: "file_list", arguments: JSON.stringify({ path: "." }) },
                },
              ]
            : undefined;
        if (body.stream === true) {
          const base = { id: `r_${call}`, object: "chat.completion.chunk", created: 1, model };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: toolCalls ? "" : "Checked workspace.",
                    ...(toolCalls
                      ? { tool_calls: toolCalls.map((t, index) => ({ index, ...t })) }
                      : {}),
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: toolCalls ? "tool_calls" : "stop" }],
              usage: {
                prompt_tokens: 100 * call,
                completion_tokens: 10,
                total_tokens: 100 * call + 10,
              },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `r_${call}`,
            object: "chat.completion",
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: toolCalls ? "" : "Checked workspace.",
                  ...(toolCalls ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 100 * call,
              completion_tokens: 10,
              total_tokens: 100 * call + 10,
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected TCP server address");
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps consecutive Chat Completions message prefixes byte-identical across one-shot --json steps", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-gw-prefix-"));
    tempDirs.push(home);
    const workspace = path.join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    const stdout: string[] = [];

    const code = await chatCommand(
      [
        "--backend",
        "gateway",
        "--model",
        "qwen4-35b",
        "--json",
        "--events",
        "--dangerously-allow-all-tools",
        "--max-turns",
        "10",
        "--no-learning",
        "--no-memory-blocks",
        "Inspect the workspace.",
      ],
      {
        workspace,
        isTty: false,
        stdout: {
          write: (chunk: string) => {
            stdout.push(chunk);
            return true;
          },
        },
        env: {
          ...process.env,
          HOME: home,
          OMEGA_HOME: path.join(home, ".omega"),
          OMEGA_MODEL_BASE_URL: baseUrl,
          OMEGA_MODEL_API_KEY: "test-key",
        },
      },
    );

    expect(code).toBe(0);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < requests.length - 1; i += 1) {
      const before = requests[i]!.messages;
      const after = requests[i + 1]!.messages;
      expect(after.length).toBeGreaterThan(before.length);
      expect(after.slice(0, before.length), `request ${i} -> ${i + 1}`).toEqual(before);
    }
    const initialSystems = requests[0]!.messages.filter((m) => m.role === "system").length;
    expect(initialSystems).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(requests[0]!.messages)).toContain("[CLTH v3.4 AUTONOMOUS EXECUTION]");
    expect(JSON.stringify(requests[0]!.messages)).toContain("<system-reminder>");
    expect(
      requests.every(
        (r) => r.messages.filter((m) => m.role === "system").length === initialSystems,
      ),
      JSON.stringify(
        requests.map((r) =>
          r.messages.map((m) => ({ role: m.role, head: String(m.content).slice(0, 80) })),
        ),
      ),
    ).toBe(true);
  });
});
