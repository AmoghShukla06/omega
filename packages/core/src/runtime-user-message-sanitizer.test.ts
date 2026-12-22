// The public SDK boundary: a caller other than chat (HTTP, scripts, embedded SDKs) sends user text
// with NUL and terminal control bytes; the provider and the run's conversation must never see them.
import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelRequest,
} from "./index.js";
import { functionModel } from "./testing/scripted-model.js";

describe("OmegaRuntime.run sanitizes user messages at the SDK boundary", () => {
  it("strips NUL and control bytes from the input and from user history before the provider sees them", async () => {
    const requests: ModelRequest[] = [];
    const model = functionModel({
      id: "sanitize-boundary",
      respond: (request) => {
        requests.push(request);
        return "ok";
      },
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry(),
      maxTurns: 2,
    });
    const spec: AgentSpec = {
      id: "sdk",
      name: "SDK",
      instructions: "Answer.",
      model: model.id,
      tools: [],
      sandbox: { mode: "none" },
    };

    await runtime.run(spec, {
      input: "a\u0000b\u001b[31m",
      history: [
        { role: "user", content: "earlier\u0007 question" },
        { role: "assistant", content: "earlier answer" },
      ],
      sessionId: "sdk-sanitize",
    });

    const userTexts = requests[0]!.messages
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    expect(userTexts).toContain("ab[31m");
    expect(userTexts).toContain("earlier question");
    expect(userTexts.join("\n")).not.toMatch(/[\u0000\u0007\u001b]/u);
  });
});
