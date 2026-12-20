import { describe, expect, it } from "vitest";
import { createChatComputerUseRuntime } from "./computer-use-runtime.js";

describe("chat computer-use runtime", () => {
  it("registers the provider tools without starting the desktop", async () => {
    const runtime = createChatComputerUseRuntime();
    try {
      expect(runtime.tools.map((tool) => tool.name)).toContain("computer_screenshot");
      expect(runtime.tools.map((tool) => tool.name)).toContain("computer_click");
      expect(runtime.status()).toMatchObject({
        enabled: true,
        desktop: "DockerDesktop",
        running: false,
        takeover: "agent",
      });
    } finally {
      await runtime.close();
    }
  });
});
