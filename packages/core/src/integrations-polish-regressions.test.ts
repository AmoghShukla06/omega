import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  defineTool,
  runAgent,
  OmegaFinalResponseRequiredError,
  type ModelProvider,
} from "./index.js";
import { resolveFutureAgiTracingConfig } from "./futureagi-tracing.js";
import { OtelEgressSink, resolveOtelEgressFromEnv } from "./otel-egress.js";

describe("integrations polish and observability defaults", () => {
  it("honors OPENAI_BASE_URL on openai: routes instead of hardcoding api.openai.com", async () => {
    const requestedUrls: string[] = [];
    const customFetch: typeof fetch = async (input) => {
      requestedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      );
      return new Response(
        JSON.stringify({
          id: "resp_1",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "from-proxy" }],
            },
          ],
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider = createProviderFromModel("openai:gpt-4o-mini", {
      env: {
        OPENAI_API_KEY: "test-key",
        OPENAI_BASE_URL: "http://127.0.0.1:41999/v1/",
      },
      fetch: customFetch,
      retry: false,
    });
    const res = await provider.generate({ messages: [{ role: "user", content: "ping" }] });
    expect(res.content).toBe("from-proxy");
    expect(requestedUrls[0]).toBe("http://127.0.0.1:41999/v1/responses");
  });

  it("includes approveTool guidance when finalization fails after every prior tool call was refused for missing approval handler", async () => {
    const gatedTool = defineTool({
      name: "mcp_write",
      description: "Mutating tool requiring approval.",
      annotations: { destructive: true },
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { ok: true };
      },
    });

    const stubbornProvider: ModelProvider = {
      id: "stubborn-tool-caller",
      supports: ["text", "tools"],
      async generate() {
        return {
          content: "",
          toolCalls: [{ id: `c-${Math.random()}`, name: "mcp_write", arguments: {} }],
        };
      },
    };

    let caught: unknown;
    try {
      await runAgent(
        {
          id: "approval-refusal-agent",
          name: "Approval Test",
          instructions: "Use mcp_write.",
          model: "stubborn-tool-caller",
          tools: ["mcp_write"],
        },
        "write",
        {
          maxTurns: 2,
          providers: [stubbornProvider],
          tools: [gatedTool],
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OmegaFinalResponseRequiredError);
    expect((caught as Error).message).toContain("approveTool");
    expect((caught as Error).message).toContain("no approval handler is configured");
  });

  it("retries OTLP 503 responses and respects Retry-After under env defaults", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const sink = resolveOtelEgressFromEnv(
      { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces" },
      {
        batchSize: 1,
        flushIntervalMs: 10_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
        fetch: async () => {
          attempts += 1;
          if (attempts <= 2) {
            return new Response("temporarily overloaded", {
              status: 503,
              headers: { "retry-after": "2" },
            });
          }
          return new Response("{}", { status: 200 });
        },
      },
    );
    expect(sink).toBeInstanceOf(OtelEgressSink);
    sink!.record({
      id: "ev-1",
      traceId: "tr-1",
      runId: "run-1",
      timestamp: new Date().toISOString(),
      kind: "run.started",
      data: {},
    });
    await sink!.flush();
    await sink!.close();
    expect(attempts).toBe(3);
    expect(delays.length).toBe(2);
    expect(delays[0]).toBeGreaterThanOrEqual(2000);
  });

  it("keeps Future AGI captureContent default-off aligned between runtime and docs", () => {
    const cfg = resolveFutureAgiTracingConfig({ FI_API_KEY: "k", FI_SECRET_KEY: "s" });
    expect(cfg?.captureContent).toBe(false);
    expect(
      resolveFutureAgiTracingConfig({
        FI_API_KEY: "k",
        FI_SECRET_KEY: "s",
        OMEGA_FI_CAPTURE_CONTENT: "true",
      })?.captureContent,
    ).toBe(true);

    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const fiDoc = readFileSync(
      path.join(repoRoot, "docs/public-docs/integrations/observability/futureagi.md"),
      "utf8",
    );
    const upgradingDoc = readFileSync(
      path.join(repoRoot, "docs/public-docs/help/upgrading.md"),
      "utf8",
    );
    const changelog = readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf8");
    expect(fiDoc).toContain("OMEGA_FI_CAPTURE_CONTENT=true");
    expect(fiDoc).not.toContain("captured by default");
    expect(upgradingDoc).toContain("OMEGA_FI_CAPTURE_CONTENT");
    expect(changelog).toContain("OMEGA_FI_CAPTURE_CONTENT=true");
  });
});
