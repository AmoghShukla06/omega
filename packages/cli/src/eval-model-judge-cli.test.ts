import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { main } from "./cli-main.js";

describe("AC4: omega eval --json CLI path with model.judge reports judge usage, cost, and actual model", () => {
  let server: Server;
  let baseUrl: string;
  let workDir: string;
  let agentCalls = 0;
  let judgeCalls = 0;

  beforeAll(async () => {
    workDir = mkdtempSync(path.join(tmpdir(), "omega-ref1566-cli-"));
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw
        ? (JSON.parse(raw) as { model?: string; stream?: boolean; messages?: Array<{ role?: string; content?: unknown }> })
        : {};
      const model = String(parsed.model ?? "gpt-4o-mini");
      const rawContent = parsed.messages?.[parsed.messages.length - 1]?.content;
      const lastUser =
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent.map((part) => (typeof part === "string" ? part : String((part as { text?: unknown }).text ?? ""))).join("\n")
            : "";
      const isJudge = lastUser.includes("Rubric:") && lastUser.includes("Candidate Output:");

      let content = "I am not sure.";
      let usage = { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 };
      if (isJudge) {
        judgeCalls += 1;
        usage = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 };
        content = lastUser.includes("Paris is the capital of France.")
          ? JSON.stringify({ score: 1, passed: true, reason: "Accurately names Paris." })
          : JSON.stringify({ score: 0, passed: false, reason: "Does not name Paris." });
      } else {
        agentCalls += 1;
        content = lastUser.includes("France") ? "Paris is the capital of France." : "Unknown city.";
      }

      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_${isJudge ? "judge" : "agent"}_${agentCalls + judgeCalls}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }]
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_${isJudge ? "judge" : "agent"}_${agentCalls + judgeCalls}`,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage
          })}\n\n`
        );
        res.end("data: [DONE]\n\n");
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `chatcmpl_${isJudge ? "judge" : "agent"}_${agentCalls + judgeCalls}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  });

  it("runs omega eval --json against a scripted loopback judge and reports judgeUsage and judge metadata", async () => {
    const specPath = path.join(workDir, "agent.json");
    const suitePath = path.join(workDir, "suite.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        id: "qa-cli-agent",
        name: "QA CLI Agent",
        model: "omega-gateway",
        instructions: "Answer geography questions."
      }),
      "utf8"
    );
    writeFileSync(
      suitePath,
      JSON.stringify({
        id: "cli-semantic-suite",
        passThreshold: 0.8,
        cases: [
          {
            id: "pass-paris",
            input: "What is the capital of France?",
            judges: [
              {
                id: "meaning",
                kind: "model.judge",
                threshold: 0.8,
                params: { rubric: "Must identify Paris as the capital of France.", model: "judge-alias-requested" }
              }
            ]
          },
          {
            id: "fail-mars",
            input: "What is the capital of Mars?",
            judges: [
              {
                id: "meaning-alias",
                kind: "model-judge",
                threshold: 0.8,
                params: { rubric: "Must identify Paris as the capital of France." }
              }
            ]
          }
        ]
      }),
      "utf8"
    );

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const origExitCode = process.exitCode;
    process.exitCode = 0;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      await main([
        "eval",
        "--spec",
        specPath,
        "--suite",
        suitePath,
        "--provider",
        "chat-completions",
        "--base-url",
        baseUrl,
        "--model",
        "gpt-4o-mini",
        "--json"
      ]);
    } finally {
      process.stdout.write = origWrite;
    }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;

    expect(exitCode).toBe(1); // 1 passed, 1 failed -> gate exits 1
    expect(agentCalls).toBe(2);
    expect(judgeCalls).toBe(2);

    const payload = JSON.parse(chunks.join("").trim()) as {
      passedCases: number;
      failedCases: number;
      judgeUsage?: { calls: number; inputTokens: number; outputTokens: number; totalTokens: number; estimatedCostUsd?: number };
      cases: Array<{ id: string; passed: boolean; judges: Array<{ id: string; metadata?: Record<string, unknown> }> }>;
    };
    expect(payload.passedCases).toBe(1);
    expect(payload.failedCases).toBe(1);
    expect(payload.judgeUsage).toMatchObject({
      calls: 2,
      inputTokens: 2000,
      outputTokens: 400,
      totalTokens: 2400
    });
    expect(typeof payload.judgeUsage?.estimatedCostUsd).toBe("number");
    expect((payload.judgeUsage?.estimatedCostUsd ?? 0)).toBeGreaterThan(0);

    const passJudgeMeta = payload.cases[0]?.judges[0]?.metadata;
    expect(passJudgeMeta).toMatchObject({
      model: "gpt-4o-mini",
      requestedModel: "judge-alias-requested",
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }
    });
  }, 30_000);
});
