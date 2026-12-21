import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

// A machine with no Playwright Chromium and no supported system browser: discovery offers no browser tools and says why.
const BROWSER_ABSENT = "browser: unavailable (no Playwright Chromium or supported system Chrome/Chromium/Edge executable; run `npx -y playwright@1.65.1 install chromium`; `omega doctor` shows what is missing)";
vi.mock("./agent-platform-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-platform-tools.js")>()),
  discoverPlatformAgentTools: async () => ({ tools: [], notes: ["web_search: set PARALLEL_API_KEY to enable", BROWSER_ABSENT] })
}));

describe("omega web says when a tool family is unavailable on this machine", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => { await handle?.close(); handle = undefined; });

  it("GET /api/tools carries the reason the browser tools are absent, and nothing that is not a refusal", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const data = (await (await fetch(`${handle.url}/api/tools`, { headers: { cookie: handle.cookie } })).json()) as { tools: Array<{ name: string }>; notes?: string[] };
    expect(data.tools.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
    expect(data.notes).toEqual([BROWSER_ABSENT]);
  });

  it("the Tools tab shows each such note in one line under its count", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const page = await (await fetch(`${handle.url}/`)).text();
    expect(page).toContain("(data.notes || []).forEach");
  });
});
