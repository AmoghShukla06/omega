import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { OMEGA_AGENTS_HELP, runOmegaAgentsCli } from "./cli.js";
import { createOmegaAgent } from "./create.js";
import { DEFAULT_BROWSER_TOOLS } from "./browser-tools.fixture.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";

// The real Playwright provider is replaced by an in-process fake: no Chromium, no network, no external site.
const state = vi.hoisted(() => ({
  available: false,
  /** What the fake's page reports as its url, text and tabs after any call; undefined: an ordinary public page. */
  pageUrl: undefined as string | undefined,
  pageText: "",
  tabs: undefined as { id: string; url: string }[] | undefined,
  /** What the provider's live tab strip reports after the call: the page the browser is really on now (a navigation that committed after the result was read). */
  liveTabs: [] as { id: string; url: string; active: boolean }[],
  /** A screenshot the fake attaches to every result, as includeScreenshot would. */
  screenshot: false,
  /** A full-page context image the fake attaches beside the viewport screenshot. */
  screenshotContext: false,
  /** A `scope` the aggregate fake saw, and the result it reports. */
  aggregateInputs: [] as unknown[],
  /** Whether the aggregate fake's page names its own record count ("1-20 of 20"). */
  indicatorFound: false,
  /** How many times the provider's live tab strip was read. */
  listTabsCalls: 0,
  /** Whether the fake provider has launched a page (the real hasPage()). */
  hasPage: true,
  /** An accessibility snapshot the fake attaches to every result (Playwright's ai mode inlines iframe content under the iframe line). */
  snapshotText: undefined as string | undefined,
  /** The urls of the frames the fake's live page holds (the main frame first); undefined: the page has no `frames()`. */
  frames: undefined as string[] | undefined,
  /** Frame lists the next `frames()` reads answer with, one per read, before `frames` applies again (a frame that comes and goes while a call runs). */
  frameReads: [] as string[][],
  /** What the fake's currentUrl() answers (the live page's url, "" with no page); undefined: the page's url. */
  currentUrl: undefined as string | undefined,
  /** How the fake's `frames()` misbehaves: it throws, answers with a non-array, or lists a frame whose `url()` throws. */
  framesFault: undefined as "throws" | "non-array" | "url-throws" | undefined,
  /** A message the fake's calls fail with, as a page's recovery context would carry it. */
  failure: undefined as string | undefined,
  created: [] as { options: Record<string, unknown>; calls: { name: string; input: unknown }[]; closed: number }[]
}));
vi.mock("@omega/browser-tools-provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/browser-tools-provider")>();
  return {
    ...actual,
    chromiumExecutableAvailable: () => state.available,
    createOmegaPlaywrightBrowserToolsProvider: (options: Record<string, unknown> = {}) => {
      const record = { options, calls: [] as { name: string; input: unknown }[], closed: 0 };
      state.created.push(record);
      const act = (name: string) => async (input: unknown) => {
        record.calls.push({ name, input });
        if (state.failure !== undefined && name !== "open") throw new Error(state.failure);
        const asked = (input as { url?: string } | undefined)?.url;
        return { action: name, url: asked === "about:blank" ? asked : state.pageUrl ?? "https://example.test/", title: "Example", textPreview: state.pageText,
          ...(state.tabs ? { tabs: state.tabs } : {}),
          ...(state.snapshotText !== undefined ? { accessibilitySnapshot: state.snapshotText } : {}),
          ...(state.screenshot ? { screenshot: "AAAA", screenshotMimeType: "image/png", providerId: "fake" } : {}),
          ...(state.screenshot && state.screenshotContext ? { screenshotContext: "BBBB", screenshotContextMimeType: "image/png" } : {}) };
      };
      return {
        open: act("open"), click: act("click"), type: act("type"), snapshot: act("snapshot"), scroll: act("scroll"),
        // The real provider backs drag and tab closing; without them the provider package leaves those tools out.
        drag: act("drag"), closeTabForModel: act("closeTabForModel"), hasPage: () => state.hasPage, listTabs: async () => { state.listTabsCalls += 1; return state.liveTabs; }, modelPixelGeneration: () => 0, assertModelPixelPublication: () => {},
        aggregateTable: async (input: unknown) => { record.calls.push({ name: "aggregateTable", input }); state.aggregateInputs.push(input);
          return { url: "https://example.test/", complete: true, pageScope: { mode: "current_page", indicatorFound: state.indicatorFound }, warnings: [], groups: [] }; },
        // The real provider answers from the live page without launching Chromium; a record read is recorded so a refusal is visible as "no call".
        currentUrl: () => state.currentUrl ?? state.pageUrl ?? "https://example.test/",
        readRecord: async (input: unknown) => { record.calls.push({ name: "readRecord", input }); return { url: state.pageUrl ?? "https://example.test/", fields: {} }; },
        page: state.frames === undefined ? undefined : { frames: () => {
          if (state.framesFault === "throws") throw new Error("frames are gone");
          if (state.framesFault === "non-array") return { length: 1, 0: { url: () => "http://10.0.0.5/" } };
          if (state.framesFault === "url-throws") return [{ url: () => { throw new Error("detached"); } }];
          return (state.frameReads.shift() ?? state.frames!).map((url) => ({ url: () => url }));
        } },
        pressKey: act("pressKey"), hover: act("hover"), selectOption: act("selectOption"), waitFor: act("waitFor"), navigate: act("navigate"), consoleMessages: act("consoleMessages"), networkRequests: act("networkRequests"),
        async close() { record.closed += 1; }
      };
    }
  };
});


const dirs: string[] = [];
beforeEach(() => { state.available = false; state.pageUrl = undefined; state.pageText = ""; state.tabs = undefined; state.failure = undefined; state.liveTabs = []; state.screenshot = false; state.screenshotContext = false; state.aggregateInputs = []; state.indicatorFound = false; state.listTabsCalls = 0; state.hasPage = true; state.snapshotText = undefined; state.frames = ["https://example.test/"]; state.frameReads = []; state.framesFault = undefined; state.currentUrl = undefined; state.created.length = 0; });
afterEach(() => cleanup(dirs));
const names = (request: ModelRequest) => request.tools.map((tool) => tool.name);
const browserNames = (request: ModelRequest) => names(request).filter((name) => name.startsWith("browser_"));
/** First call opens a page, the second answers with the tool's result text. */
const opener = () => functionModel({
  respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("b", "browser_open", { url: "https://example.test/" })] } : toolText(request, "b")
});

describe("Omega Agents browser (on by default)", () => {
  it("a default handle lists the browser tools and the browser capability", async () => {
    const root = await workspace(dirs);
    const provider = opener();
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
    expect(handle.capabilities.find((c) => c.name === "browser")?.status).toBe("configured");
    await handle.run("Open the page.");
    expect(browserNames(provider.requests[0]!)).toEqual(expect.arrayContaining(["browser_open", "browser_snapshot", "browser_click", "browser_type", "browser_navigate"]));
    expect(browserNames(provider.requests[0]!).sort()).toEqual([...DEFAULT_BROWSER_TOOLS].sort());
    await handle.close();
  });

  it("without Chromium each browser call returns a clear install-Chromium refusal, with no approval asked and no browser started", async () => {
    const root = await workspace(dirs);
    const provider = opener();
    const asked: string[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: (request) => { asked.push(request.toolName); return false; } });
    const result = await handle.run("Open the page.");
    expect(result.output).toMatch(/Chromium/);
    expect(result.output).toContain("npx -y playwright@1.65.1 install chromium");
    expect(result.output).toContain("omega doctor");
    expect(state.created).toHaveLength(0);
    expect(asked).toEqual([]);
    await handle.close();
  });

  it("with Chromium a call runs only after its own approval, and the run closes the browser it started", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const denied = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => false });
    await denied.run("Open the page.");
    expect(state.created.flatMap((record) => record.calls)).toEqual([]);
    await denied.close();

    const approvals: string[] = [];
    const allowed = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: (request) => { approvals.push(request.toolName); return true; } });
    const result = await allowed.run("Open the page.");
    expect(approvals).toEqual(["browser_open"]);
    const used = state.created.filter((record) => record.calls.length > 0);
    expect(used).toHaveLength(1);
    expect(used[0]!.calls.map((c) => c.name)).toEqual(["open"]);
    expect(result.output).toContain("example.test");
    expect(used[0]!.closed).toBe(1);
    // Headless, text-first like the cli host: no screenshot attached to every step.
    expect(used[0]!.options).toMatchObject({ headless: true, screenshot: false });
    await allowed.close();
  });

  it("browser: false opts out: no browser tools, no provider, capability unavailable", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const provider = opener();
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, browser: false });
    expect(handle.capabilities.find((c) => c.name === "browser")?.status).toBe("unavailable");
    await handle.run("Open the page.");
    expect(browserNames(provider.requests[0]!)).toEqual([]);
    expect(state.created).toHaveLength(0);
    await handle.close();
  });

  it("passes the allowed-origin policy to the provider and refuses an invalid origin at creation", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true, browser: { allowedOrigins: ["https://example.test"] } });
    await handle.run("Open the page.");
    expect(state.created.at(-1)!.options).toMatchObject({ allowedOrigins: ["https://example.test"] });
    await handle.close();
    await expect(createOmegaAgent({ provider: opener(), workspaceRoot: root, browser: { allowedOrigins: ["https://example.test/path"] } })).rejects.toThrow(/origin/i);
  });

  it("a named session created without the browser continues without it; a new session gets it", async () => {
    const root = await workspace(dirs);
    const first = functionModel({ respond: () => "first" });
    const off = await createOmegaAgent({ provider: first, workspaceRoot: root, browser: false });
    expect((await off.run({ task: "Hello.", sessionId: "legacy" })).status).toBe("completed");
    await off.close();

    const second = functionModel({ id: first.id, respond: () => "second" });
    const on = await createOmegaAgent({ provider: second, workspaceRoot: root });
    const continued = await on.run({ task: "Again.", sessionId: "legacy" });
    expect(continued.status).toBe("completed");
    expect(browserNames(second.requests[0]!)).toEqual([]);
    await on.run({ task: "New.", sessionId: "fresh" });
    expect(browserNames(second.requests[1]!)).toContain("browser_open");
    await on.close();
  });

  it("the omega agents command documents --no-browser as the opt-out", () => {
    expect(OMEGA_AGENTS_HELP).toMatch(/--no-browser\s+\S/);
  });

  it("omega agents run --no-browser turns the browser off; without the flag it is on", async () => {
    const root = await workspace(dirs);
    const browserRow = async (...flags: string[]) => {
      let stdout = "", stderr = "";
      const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
      const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
      let code: number;
      try { code = await runOmegaAgentsCli(["run", "hello", "--model", "echo", "--workspace", root, "--json", ...flags]); }
      finally { out.mockRestore(); err.mockRestore(); }
      expect(code, stderr).toBe(0);
      return (JSON.parse(stdout) as { capabilities: { name: string; status: string }[] }).capabilities.find((c) => c.name === "browser")?.status;
    };
    expect(await browserRow("--no-browser")).toBe("unavailable");
    expect(await browserRow()).toBe("configured");
  });

  const openTo = (url: string) => functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("b", "browser_open", { url })] } : toolText(request, "b") });
  const providerCalls = () => state.created.flatMap((record) => record.calls);

  it("without allowedOrigins browser_open refuses file: and other non-http(s) URLs: the provider is never called", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const url of ["file:///home/u/.ssh/id_rsa", "file:///srv/work/.env", "javascript:alert(1)", "ftp://example.test/x", "view-source:https://example.test/", "not a url"]) {
      state.created.length = 0;
      const handle = await createOmegaAgent({ provider: openTo(url), workspaceRoot: root, approval: () => true });
      const result = await handle.run("Open the page.");
      expect(providerCalls(), url).toEqual([]);
      expect(result.output, url).toMatch(/Refused, nothing was opened/);
      await handle.close();
    }
  });

  // One agent per address and one test per address: together they took up to the whole time limit of a test on a busy CI machine.
  it.each([
    "http://localhost:3000/", "http://app.localhost/", "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://10.0.0.5/", "http://172.16.0.1/",
    "http://172.31.255.255/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://0.0.0.0/", "http://100.64.0.1/", "http://[::1]/", "http://[::]/",
    "http://[::ffff:127.0.0.1]/", "http://[::ffff:169.254.169.254]/", "http://[fd00::1]/", "http://[fe80::1]/", "http://metadata.google.internal/", "http://printer.local/", "http://intranet/", "http://localhost./", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:7f00:1::]/", "http://[fec0::1]/"
  ])("without allowedOrigins browser_open refuses the loopback, private, link-local or metadata host of %s", async (url) => {
    state.available = true;
    const handle = await createOmegaAgent({ provider: openTo(url), workspaceRoot: await workspace(dirs), approval: () => true });
    const result = await handle.run("Open the page.");
    expect(providerCalls()).toEqual([]);
    expect(result.output).toMatch(/Refused, nothing was opened/);
    await handle.close();
  });

  it.each(["https://example.test/", "https://example.test./", "http://93.184.216.34/", "http://172.32.0.1/", "http://[2606:4700::1111]/"])("without allowedOrigins browser_open opens the public address %s", async (url) => {
    state.available = true;
    const handle = await createOmegaAgent({ provider: openTo(url), workspaceRoot: await workspace(dirs), approval: () => true });
    await handle.run("Open the page.");
    expect(providerCalls().map((c) => c.name)).toEqual(["open"]);
    await handle.close();
  });

  it("a private origin listed in allowedOrigins is reachable; the provider's own origin policy then decides", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const handle = await createOmegaAgent({ provider: openTo("http://127.0.0.1:3000/"), workspaceRoot: root, approval: () => true, browser: { allowedOrigins: ["http://127.0.0.1:3000"] } });
    await handle.run("Open the page.");
    expect(providerCalls().map((c) => c.name)).toEqual(["open"]);
    await handle.close();
  });

  it("the capability row states the default reach: public http(s) only; listed origins and the no-Chromium text are pinned", async () => {
    const root = await workspace(dirs);
    const detail = async (browser?: { allowedOrigins: string[] }) => {
      const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, ...(browser ? { browser } : {}) });
      const text = handle.capabilities.find((c) => c.name === "browser")!.detail;
      await handle.close();
      return text;
    };
    const open = await detail();
    expect(open).toContain("public http(s)");
    expect(open).toMatch(/loopback, private and link-local/);
    expect(open).not.toContain("Any http(s) origin");
    expect(open).toContain("already sent");
    expect(open).toContain("live page");
    expect(open).toContain("No Chromium was found");
    expect(await detail({ allowedOrigins: ["https://example.test"] })).toContain("limited to https://example.test");
    expect(await detail({ allowedOrigins: [] })).toContain("limited to no origin");
    state.available = true;
    expect(await detail()).not.toContain("No Chromium was found");
  });

  it("approval is exact per call: two browser_open calls with different URLs ask twice, with their own arguments", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const provider = functionModel({ respond: (request, { call: n }) => n === 1
      ? { toolCalls: [call("a", "browser_open", { url: "https://a.example.test/" }), call("b", "browser_open", { url: "https://b.example.test/" })] } : "done" });
    const asked: unknown[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: (request) => { asked.push(request.arguments); return request.arguments.url === "https://a.example.test/"; } });
    await handle.run("Open both.");
    expect(asked).toEqual([{ url: "https://a.example.test/" }, { url: "https://b.example.test/" }]);
    expect(providerCalls()).toHaveLength(1);
    expect(providerCalls()[0]).toMatchObject({ name: "open", input: { url: "https://a.example.test/" } });
    await handle.close();
  });

  it("with no approval callback a browser call is denied and the provider is never called; durableApprovals suspends on it", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const none = await createOmegaAgent({ provider: opener(), workspaceRoot: root });
    await none.run("Open the page.");
    expect(providerCalls()).toEqual([]);
    await none.close();
    expect(state.created.every((record) => record.closed === 1)).toBe(true);

    const durable = await createOmegaAgent({ provider: opener(), workspaceRoot: root, durableApprovals: true });
    const suspended = await durable.run({ task: "Open the page.", sessionId: "pending" });
    expect(suspended.status).toBe("suspended");
    expect(suspended.pendingApproval?.requests.map((r) => r.toolName)).toEqual(["browser_open"]);
    expect(providerCalls()).toEqual([]);
    await durable.close();
  });

  it("a denied run still closes the browser it created", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const denied = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => false });
    await denied.run("Open the page.");
    await denied.close();
    expect(state.created.length).toBeGreaterThan(0);
    expect(state.created.map((record) => record.closed)).toEqual(state.created.map(() => 1));
  });

  it("a delegated specialist's browser tool needs approval and reaches the per-run browser only when approved", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const build = () => functionModel({ respond: (request, { call: n }) => {
      const child = !String(request.messages.find((m) => m.role === "system")?.content ?? "").includes("omega_delegate") && request.tools.some((t) => t.name === "browser_open") && !request.tools.some((t) => t.name === "omega_delegate");
      if (child) return request.messages.some((m) => m.role === "tool") ? "child done" : { toolCalls: [call("cb", "browser_open", { url: "https://example.test/" })] };
      return n === 1 ? { toolCalls: [call("d", "omega_delegate", { agent: "surfer", task: "Open the page." })] } : "parent done";
    } });
    const subagents = [{ name: "surfer", description: "Browses", instructions: "Open pages.", tools: ["browser_open"] }];
    const asked: string[] = [];
    const denied = await createOmegaAgent({ provider: build(), workspaceRoot: root, delegation: { subagents }, approval: (request) => { asked.push(request.toolName); return request.toolName !== "browser_open"; } });
    await denied.run("Delegate.");
    expect(asked).toContain("browser_open");
    expect(providerCalls()).toEqual([]);
    await denied.close();
    state.created.length = 0;
    const allowed = await createOmegaAgent({ provider: build(), workspaceRoot: root, delegation: { subagents }, approval: () => true });
    await allowed.run("Delegate.");
    expect(providerCalls().map((c) => c.name)).toEqual(["open"]);
    await allowed.close();
  });

  it("canonicalizes allowedOrigins, passes headless:false, and refuses malformed browser options", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true, browser: { allowedOrigins: ["HTTPS://Example.test:443"], headless: false } });
    await handle.run("Open the page.");
    expect(state.created.at(-1)!.options).toMatchObject({ allowedOrigins: ["https://example.test"], headless: false });
    await handle.close();
    const make = (browser: unknown) => createOmegaAgent({ provider: opener(), workspaceRoot: root, browser: browser as never });
    await expect(make({ headless: "yes" })).rejects.toThrow(/headless must be a boolean/);
    await expect(make({ surprise: 1 })).rejects.toThrow(/unknown option/);
    await expect(make("on")).rejects.toThrow(/browser must be/);
  });

  it("a session created with the browser is refused by a handle created with browser: false", async () => {
    const root = await workspace(dirs);
    const first = functionModel({ respond: () => "first" });
    const on = await createOmegaAgent({ provider: first, workspaceRoot: root });
    expect((await on.run({ task: "Hello.", sessionId: "wide" })).status).toBe("completed");
    await on.close();
    const off = await createOmegaAgent({ provider: functionModel({ id: first.id, respond: () => "second" }), workspaceRoot: root, browser: false });
    await expect(off.run({ task: "Again.", sessionId: "wide" })).rejects.toMatchObject({ code: "mismatch" });
    await off.close();
  });

  it("a legacy session (created without the browser) can still be given a model and reconciled-checked", async () => {
    const root = await workspace(dirs);
    const first = functionModel({ respond: () => "first" });
    const off = await createOmegaAgent({ provider: first, workspaceRoot: root, browser: false, durableApprovals: true });
    await off.run({ task: "Hello.", sessionId: "legacy" });
    await off.close();
    const on = await createOmegaAgent({ provider: functionModel({ id: first.id, respond: () => "second" }), workspaceRoot: root, durableApprovals: true });
    await expect(on.setSessionModel("legacy", null)).resolves.toBeUndefined();
    await expect(on.reconcile({ sessionId: "legacy", outcomes: {} })).rejects.toMatchObject({ code: "not_suspended" });
    await on.close();
  });

  it("a mounted browser refuses every call after close()", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const open = mount.tools.find((tool) => tool.name === "browser_open")!;
    const context = { signal: new AbortController().signal } as never;
    await expect(Promise.resolve(open.execute({ url: "https://example.test/" }, context))).resolves.toBeDefined();
    await mount.close();
    await expect(Promise.resolve().then(() => open.execute({ url: "https://example.test/" }, context))).rejects.toThrow(/browser is closed/);
    expect(providerCalls()).toHaveLength(1);
  });
  it("the model sees the same exact browser tool set with and without a Chromium, and no upload tool it cannot use", async () => {
    const root = await workspace(dirs);
    const seen: string[][] = [];
    for (const available of [false, true]) {
      state.available = available;
      const provider = opener();
      const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true });
      await handle.run("Open the page.");
      seen.push(browserNames(provider.requests[0]!).sort());
      await handle.close();
    }
    expect(seen[0]).toEqual([...DEFAULT_BROWSER_TOOLS].sort());
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[1]).toHaveLength(22);
    expect(seen[1]).not.toContain("browser_upload_file");
  });

  it("the mounted tools are exactly the default set, and every url-taking tool among them is guarded", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const resolved = (await resolveBrowserOptions(undefined))!;
    expect([...resolved.toolNames].sort()).toEqual([...DEFAULT_BROWSER_TOOLS].sort());
    expect(mountBrowser(resolved).tools.map((tool) => tool.name).sort()).toEqual([...DEFAULT_BROWSER_TOOLS].sort());
    const urlTools = mountBrowser(resolved).tools.filter((tool) => Object.hasOwn((tool.inputSchema as { properties?: object }).properties ?? {}, "url")).map((tool) => tool.name);
    expect(urlTools).toEqual(["browser_open"]);
  });

  const click = () => functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("c", "browser_click", { ref: "e12" })] } : toolText(request, "c") });

  it("a redirect from an approved public page to a private host: the page content is dropped, the browser returns to about:blank and the call is refused", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const landing of ["http://169.254.169.254/latest/meta-data/iam/", "http://127.0.0.1:8080/admin", "http://localhost/", "http://10.1.2.3/", "http://192.168.0.1/", "http://[::1]/", "http://metadata.google.internal/"]) {
      state.created.length = 0;
      state.pageUrl = landing;
      state.pageText = "SECRET-PAGE-TEXT";
      const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
      const result = await handle.run("Open the page.");
      expect(result.output, landing).toMatch(/Refused: the page moved to a host outside the default reach/);
      expect(result.output, landing).not.toContain("SECRET-PAGE-TEXT");
      expect(providerCalls().map((c) => c.name), landing).toEqual(["open", "open"]);
      expect(providerCalls()[1]!.input, landing).toEqual({ url: "about:blank" });
      await handle.close();
    }
  });

  it("a clicked link that lands on a private host is refused the same way, and a public landing page is returned", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.pageUrl = "http://169.254.169.254/latest/meta-data/";
    state.pageText = "SECRET-PAGE-TEXT";
    const refused = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    const result = await refused.run("Click it.");
    expect(result.output).toMatch(/Refused: the page moved/);
    expect(result.output).not.toContain("SECRET-PAGE-TEXT");
    expect(providerCalls().map((c) => c.name)).toEqual(["click", "open"]);
    await refused.close();

    state.created.length = 0;
    state.pageUrl = "https://other.example.test/next";
    const allowed = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    expect((await allowed.run("Click it.")).output).toContain("other.example.test");
    expect(providerCalls().map((c) => c.name)).toEqual(["click"]);
    await allowed.close();
  });

  it("an about:blank result is not refused, and tabs on private hosts are left out of the tab list", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.pageUrl = "about:blank";
    const blank = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
    expect((await blank.run("Open the page.")).output).not.toMatch(/Refused/);
    await blank.close();

    state.pageUrl = undefined;
    state.tabs = [{ id: "t1", url: "https://example.test/" }, { id: "t2", url: "http://169.254.169.254/" }, { id: "t3", url: "about:blank" }];
    const tabs = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
    const output = (await tabs.run("Open the page.")).output;
    expect(output).toContain("t1");
    expect(output).toContain("t3");
    expect(output).not.toContain("t2");
    expect(output).not.toContain("169.254.169.254");
    await tabs.close();
  });

  it("with allowedOrigins the provider's own policy decides: no after-call guard, no about:blank detour", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.pageUrl = "http://127.0.0.1:3000/app";
    const handle = await createOmegaAgent({ provider: openTo("http://127.0.0.1:3000/"), workspaceRoot: root, approval: () => true, browser: { allowedOrigins: ["http://127.0.0.1:3000"] } });
    const result = await handle.run("Open the page.");
    expect(result.output).not.toMatch(/Refused/);
    expect(providerCalls().map((c) => c.name)).toEqual(["open"]);
    await handle.close();
  });

  it("only the reserved parts of 192.0.0.0/16 are refused: 192.0.0.x and 192.0.2.x, not public 192.0.78.x", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const [url, refused] of [["http://192.0.0.8/", true], ["http://192.0.2.1/", true], ["http://192.0.78.1/", false], ["http://192.0.3.1/", false]] as const) {
      state.created.length = 0;
      const handle = await createOmegaAgent({ provider: openTo(url), workspaceRoot: root, approval: () => true });
      const result = await handle.run("Open the page.");
      expect(providerCalls().length > 0, url).toBe(!refused);
      if (refused) expect(result.output, url).toMatch(/Refused, nothing was opened/);
      await handle.close();
    }
  });
  it("a failing call on a page outside the default reach returns no page details and sends the browser to about:blank; a failure elsewhere passes through", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.failure = "Timeout. Page: http://169.254.169.254/admin (Metadata) controls: [button SECRET-LABEL]";
    const refused = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    const result = await refused.run("Click it.");
    expect(result.output).toMatch(/Refused: the call failed on a page outside the default reach/);
    expect(result.output).not.toContain("SECRET-LABEL");
    expect(providerCalls().map((c) => c.name)).toEqual(["click", "open"]);
    await refused.close();
    state.created.length = 0;
    state.failure = "Timeout. Page: https://example.test/ (Example) controls: [button PUBLIC-LABEL]";
    const passed = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    expect((await passed.run("Click it.")).output).toContain("PUBLIC-LABEL");
    expect(providerCalls().map((c) => c.name)).toEqual(["click"]);
    await passed.close();
  });

  it("without allowedOrigins an absolute href for browser_read_record and scope all_pages for browser_table_aggregate are refused before the provider is called", async () => {
    state.available = true;
    const root = await workspace(dirs);
    const run = async (tool: string, input: Record<string, unknown>) => {
      state.created.length = 0;
      const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", tool, input)] } : toolText(request, "r") });
      const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: () => true });
      const out = (await handle.run("Go.")).output;
      await handle.close();
      return out;
    };
    expect(await run("browser_read_record", { href: "http://169.254.169.254/latest/", fields: ["email"] })).toMatch(/Refused, nothing was opened/);
    expect(await run("browser_read_record", { href: "http://127.0.0.1:8080/x", fields: ["email"] })).toMatch(/Refused, nothing was opened/);
    expect(await run("browser_table_aggregate", { groupByColumn: "status", scope: "all_pages" })).toMatch(/Refused, nothing was opened: scope all_pages/);
    expect(providerCalls()).toEqual([]);
  });

  const liveOn = (url: string) => { state.liveTabs = [{ id: "t1", url, active: true }]; };

  it("a page that moved to a private host after the result's url was read is refused from the live tab, on success and on failure", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const live of ["http://169.254.169.254/latest/meta-data/iam/", "http://127.0.0.1:8080/", "http://[::1]/"]) {
      state.created.length = 0;
      state.pageUrl = "https://example.test/";
      state.pageText = "SECRET-PAGE-TEXT";
      liveOn(live);
      const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
      const result = await handle.run("Open the page.");
      expect(result.output, live).toMatch(/Refused: the page moved to a host outside the default reach/);
      expect(result.output, live).not.toContain("SECRET-PAGE-TEXT");
      expect(providerCalls().map((c) => c.name), live).toEqual(["open", "open"]);
      expect(providerCalls()[1]!.input, live).toEqual({ url: "about:blank" });
      await handle.close();
    }
    state.created.length = 0;
    state.failure = "Timeout. controls: [button SECRET-LABEL]";
    const failing = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    const failed = await failing.run("Click it.");
    expect(failed.output).toMatch(/Refused/);
    expect(failed.output).not.toContain("SECRET-LABEL");
    expect(providerCalls().map((c) => c.name)).toEqual(["click", "open"]);
    await failing.close();
  });

  it("a live tab on a public page or about:blank passes", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const live of ["https://example.test/", "about:blank", ""]) {
      state.created.length = 0;
      liveOn(live);
      const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
      expect((await handle.run("Open the page.")).output, live).not.toMatch(/Refused/);
      await handle.close();
    }
  });

  it("the tool description and the scope field tell the model that the default is the current page, and an unproved total is not complete", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const aggregate = mount.tools.find((tool) => tool.name === "browser_table_aggregate")!;
    expect(aggregate.description).not.toMatch(/merges every page/);
    expect(aggregate.description).toMatch(/current_page/);
    const scope = ((aggregate.inputSchema as { properties: Record<string, { description?: string }> }).properties)["scope"]!;
    expect(scope.description).toMatch(/current_page/);
    const context = { signal: new AbortController().signal } as never;
    const forced = await aggregate.execute({ groupByColumn: "status" }, context) as { complete: boolean; warnings: string[] };
    expect(state.aggregateInputs).toEqual([{ groupByColumn: "status", scope: "current_page" }]);
    expect(forced.complete).toBe(false);
    expect(forced.warnings.join(" ")).toMatch(/current page only/);
    // An explicit current_page is the same one-page total: the same rule applies.
    const chosen = await aggregate.execute({ groupByColumn: "status", scope: "current_page" }, context) as { complete: boolean; warnings: string[] };
    expect(chosen.complete).toBe(false);
    expect(chosen.warnings.join(" ")).toMatch(/current page only/);
    await mount.close();
  });

  it("a screenshot is held back and released after the page check: a refused call emits no media, an approved page emits it", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
    const emitted: unknown[] = [];
    const context = { signal: new AbortController().signal, emitMedia: (parts: unknown[]) => { emitted.push(...parts); return { accepted: true }; } } as never;
    state.screenshot = true;
    state.pageUrl = "http://169.254.169.254/latest/meta-data/";
    await expect(Promise.resolve(clickTool.execute({ ref: "e12", includeScreenshot: true }, context))).rejects.toThrow(/Refused: the page moved/);
    expect(emitted).toEqual([]);
    state.pageUrl = undefined;
    liveOn("http://127.0.0.1/");
    await expect(Promise.resolve(clickTool.execute({ ref: "e12", includeScreenshot: true }, context))).rejects.toThrow(/Refused: the page moved/);
    expect(emitted).toEqual([]);
    state.liveTabs = [];
    await clickTool.execute({ ref: "e12", includeScreenshot: true }, context);
    expect(emitted.filter((part) => (part as { type: string }).type === "image")).toHaveLength(1);
    await mount.close();
  });

  describe("the screenshot fields match what the sink received", () => {
    type Answer = { accepted: boolean; reason?: string };
    const run = async (answer: (images: number) => Answer) => {
      state.available = true;
      const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
      const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
      const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
      const images: string[] = [];
      const context = { signal: new AbortController().signal, emitMedia: (parts: { type: string; data?: string }[]) => {
        const image = parts.find((part) => part.type === "image");
        const reply = answer(images.length);
        if (reply.accepted && image?.data !== undefined) images.push(image.data);
        return reply;
      } } as never;
      state.screenshot = true;
      state.screenshotContext = true;
      const result = await clickTool.execute({ ref: "e12", includeScreenshot: true }, context) as Record<string, unknown>;
      return { result, images, mount };
    };

    it("lists both images when the sink takes both", async () => {
      const { result, images, mount } = await run(() => ({ accepted: true }));
      expect(images).toEqual(["AAAA", "BBBB"]);
      expect(result["screenshotImages"]).toHaveLength(2);
      expect(result).toMatchObject({ screenshotDeliveredAsMedia: true, screenshotContextDeliveredAsMedia: true });
      await mount.close();
    });

    it("lists no image when the page check refuses the held media", async () => {
      state.pageUrl = undefined;
      state.frames = ["https://example.test/"];
      state.frameReads = [["https://example.test/"], ["http://10.0.0.5/"]];
      const { result, images, mount } = await run(() => ({ accepted: true }));
      expect(images).toEqual([]);
      expect(result).toMatchObject({ screenshotDeliveredAsMedia: false, screenshotMediaOmitted: true, screenshotContextDeliveredAsMedia: false });
      expect(result).not.toHaveProperty("screenshotImages");
      await mount.close();
    });

    it("lists the viewport image alone when the sink refuses the context image", async () => {
      const { result, images, mount } = await run((count) => count === 0 ? { accepted: true } : { accepted: false, reason: "media_budget" });
      expect(images).toEqual(["AAAA"]);
      expect(result).toMatchObject({ screenshotDeliveredAsMedia: true, screenshotContextDeliveredAsMedia: false, screenshotContextOmitted: true });
      expect(result["screenshotImages"]).toHaveLength(1);
      expect(String((result["screenshotImages"] as string[])[0])).toMatch(/^1: viewport/u);
      expect(result).not.toHaveProperty("screenshotMediaOmitted");
      await mount.close();
    });

    it("releases no context image and lists no image when the sink refuses the viewport", async () => {
      const asked: number[] = [];
      const { result, images, mount } = await run((count) => { asked.push(count); return { accepted: false, reason: "provider_unsupported" }; });
      expect(images).toEqual([]);
      expect(asked).toHaveLength(1);
      expect(result).toMatchObject({ screenshotDeliveredAsMedia: false, screenshotMediaOmitted: true, screenshotMediaOmissionReason: "provider_unsupported", screenshotContextDeliveredAsMedia: false });
      expect(result).not.toHaveProperty("screenshotImages");
      await mount.close();
    });
  });

  it("a protocol-relative or backslash href to a private host is refused before the provider is called", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const href of ["//169.254.169.254/x", "/\\10.0.0.1/", "\\\\127.0.0.1/x"]) {
      state.created.length = 0;
      const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", "browser_read_record", { href, fields: ["email"] })] } : toolText(request, "r") });
      const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: () => true });
      expect((await handle.run("Go.")).output, href).toMatch(/Refused, nothing was opened/);
      expect(providerCalls(), href).toEqual([]);
      await handle.close();
    }
    state.created.length = 0;
    const ok = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", "browser_read_record", { href: "/orders/7", fields: ["email"] })] } : toolText(request, "r") });
    const handle = await createOmegaAgent({ provider: ok, workspaceRoot: root, approval: () => true });
    expect((await handle.run("Go.")).output).not.toMatch(/Refused, nothing was opened/);
    await handle.close();
  });

  it("an href that cannot be resolved to an address is refused before the provider is called", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const href of ["//[", "http://[::1"]) {
      state.created.length = 0;
      const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", "browser_read_record", { href, fields: ["email"] })] } : toolText(request, "r") });
      const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: () => true });
      expect((await handle.run("Go.")).output, href).toMatch(/Refused, nothing was opened: the href is not an address that can be checked/);
      expect(providerCalls(), href).toEqual([]);
      await handle.close();
    }
  });

  it("tabs the provider reports as an empty url (about:blank) stay in the tab list", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.tabs = [{ id: "t1", url: "https://example.test/" }, { id: "t2", url: "http://169.254.169.254/" }, { id: "t3", url: "" }];
    const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
    const output = (await handle.run("Open the page.")).output;
    expect(output).toContain("t3");
    expect(output).not.toContain("t2");
    await handle.close();
  });

  it("after close() the guard does not send the closed provider to about:blank", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const open = mount.tools.find((tool) => tool.name === "browser_open")!;
    state.pageUrl = "http://169.254.169.254/";
    const pending = Promise.resolve(open.execute({ url: "https://example.test/" }, { signal: new AbortController().signal } as never));
    const settled = pending.catch((error: Error) => error.message);
    await mount.close();
    expect(await settled).toMatch(/Refused/);
    expect(providerCalls().map((c) => c.name)).toEqual(["open"]);
  });
  it("an absolute href is judged on its own: scheme spellings that resolve onto a private host are refused before the provider is called", async () => {
    state.available = true;
    const root = await workspace(dirs);
    for (const href of ["http:169.254.169.254/x", "HTTP:10.0.0.1/", "http:/10.0.0.1/", "https:169.254.169.254/latest/", " http:10.0.0.1/", "http:\\\\127.0.0.1/", "//169.254.169.254/x", "/\\10.0.0.1/", "\\\\127.0.0.1/x", "\\/10.0.0.1/"]) {
      state.created.length = 0;
      const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", "browser_read_record", { href, fields: ["email"] })] } : toolText(request, "r") });
      const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: () => true });
      expect((await handle.run("Go.")).output, href).toMatch(/Refused, nothing was opened/);
      expect(providerCalls(), href).toEqual([]);
      await handle.close();
    }
    // A public absolute href and a relative one are not refused.
    for (const href of ["https://example.test/orders/7", "http:example.test/a", "orders/7", "/orders/7", "?page=2", "#row"]) {
      state.created.length = 0;
      const model = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("r", "browser_read_record", { href, fields: ["email"] })] } : toolText(request, "r") });
      const handle = await createOmegaAgent({ provider: model, workspaceRoot: root, approval: () => true });
      expect((await handle.run("Go.")).output, href).not.toMatch(/Refused, nothing was opened/);
      expect(providerCalls().map((c) => c.name), href).toEqual(["readRecord"]);
      await handle.close();
    }
  });

  it("an explicit current_page and an omitted scope are judged by the same completeness rule, and a page-reported count keeps its total complete", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const aggregate = mount.tools.find((tool) => tool.name === "browser_table_aggregate")!;
    const context = { signal: new AbortController().signal } as never;
    for (const input of [{ groupByColumn: "status" }, { groupByColumn: "status", scope: "current_page" }]) {
      state.indicatorFound = false;
      const unproved = await aggregate.execute(input, context) as { complete: boolean; warnings: string[] };
      expect(unproved.complete, JSON.stringify(input)).toBe(false);
      expect(unproved.warnings.join(" ")).toMatch(/current page only/);
      state.indicatorFound = true;
      const proved = await aggregate.execute(input, context) as { complete: boolean; warnings: string[] };
      expect(proved.complete, JSON.stringify(input)).toBe(true);
      expect(proved.warnings).toEqual([]);
    }
    await mount.close();
  });

  it("a screenshot the real media sink refuses is reported as omitted, not delivered", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
    state.screenshot = true;
    const refusing = { signal: new AbortController().signal, emitMedia: () => ({ accepted: false, reason: "budget_exceeded" }) } as never;
    const refused = await clickTool.execute({ ref: "e12", includeScreenshot: true }, refusing) as Record<string, unknown>;
    expect(refused["screenshotDeliveredAsMedia"]).toBe(false);
    expect(refused["screenshotMediaOmitted"]).toBe(true);
    expect(refused["screenshotMediaOmissionReason"]).toBe("budget_exceeded");
    const throwing = { signal: new AbortController().signal, emitMedia: () => { throw new Error("sink closed"); } } as never;
    const failed = await clickTool.execute({ ref: "e12", includeScreenshot: true }, throwing) as Record<string, unknown>;
    expect(failed["screenshotDeliveredAsMedia"]).toBe(false);
    expect(failed["screenshotMediaOmitted"]).toBe(true);
    const accepting = { signal: new AbortController().signal, emitMedia: () => ({ accepted: true }) } as never;
    const accepted = await clickTool.execute({ ref: "e12", includeScreenshot: true }, accepting) as Record<string, unknown>;
    expect(accepted["screenshotDeliveredAsMedia"]).toBe(true);
    expect(accepted["screenshotMediaOmitted"]).toBeUndefined();
    await mount.close();
  });

  it("after close() the live tab strip is not read", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const open = mount.tools.find((tool) => tool.name === "browser_open")!;
    const pending = Promise.resolve(open.execute({ url: "https://example.test/" }, { signal: new AbortController().signal } as never));
    const settled = pending.catch((error: Error) => error.message);
    await mount.close();
    await settled;
    expect(state.listTabsCalls).toBe(0);
  });

  it("a failed call that leaves the browser on its error page keeps its own error, while a successful result on that page is refused", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.failure = "Timeout waiting for the button";
    state.liveTabs = [{ id: "t1", url: "chrome-error://chromewebdata/", active: true }];
    const failing = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    const failed = await failing.run("Click it.");
    expect(failed.output).toContain("Timeout waiting for the button");
    expect(failed.output).not.toMatch(/outside the default reach/);
    await failing.close();
    state.created.length = 0;
    state.failure = undefined;
    const ok = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
    expect((await ok.run("Open the page.")).output).toMatch(/Refused: the page moved/);
    await ok.close();
  });
  it("a failed call before any page exists does not launch the browser to read the live tab", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.failure = "Browser launch failed: missing libgbm";
    state.hasPage = false;
    const failing = await createOmegaAgent({ provider: click(), workspaceRoot: root, approval: () => true });
    const failed = await failing.run("Click it.");
    expect(failed.output).toContain("Browser launch failed");
    expect(failed.output).not.toMatch(/outside the default reach/);
    expect(state.listTabsCalls).toBe(0);
    await failing.close();
  });
  it("iframe content in an accessibility snapshot is not shown: the default reach cannot see a frame's origin", async () => {
    state.available = true;
    const root = await workspace(dirs);
    state.snapshotText = ["- document:", "  - heading \"Orders\" [level=1]", "  - iframe [ref=f1e3]:", "    - document:", "      - text: FRAME-SECRET-169.254.169.254", "      - button \"Send\" [ref=f1e9]", "  - link \"Next\" [ref=e7]"].join("\n");
    const handle = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true });
    const output = (await handle.run("Open the page.")).output;
    expect(output).toContain("Orders");
    expect(output).toContain("Next");
    expect(output).toContain("iframe [ref=f1e3]");
    expect(output).not.toContain("FRAME-SECRET");
    expect(output).not.toContain("f1e9");
    await handle.close();
    // With allowedOrigins the provider's own origin policy decides: the snapshot is left as it is.
    state.created.length = 0;
    const limited = await createOmegaAgent({ provider: opener(), workspaceRoot: root, approval: () => true, browser: { allowedOrigins: ["https://example.test"] } });
    expect((await limited.run("Open the page.")).output).toContain("FRAME-SECRET");
    await limited.close();
  });

  it("a public page that frames a private-origin page releases no screenshot, and the result says why", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    state.screenshot = true;
    const emitted: unknown[] = [];
    const context = { signal: new AbortController().signal, emitMedia: (parts: unknown) => { emitted.push(parts); return { accepted: true }; } } as never;
    for (const frame of ["http://169.254.169.254/admin", "http://127.0.0.1:8080/", "https://10.0.0.5/x", "file:///etc/passwd", "data:text/html,secret", "javascript:alert(1)", "chrome-error://chromewebdata/"]) {
      state.frames = ["https://example.test/", "https://ads.example.test/frame", frame];
      const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
      const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
      const result = await clickTool.execute({ ref: "e12", includeScreenshot: true }, context) as Record<string, unknown>;
      expect(emitted, frame).toEqual([]);
      expect(result["screenshotDeliveredAsMedia"], frame).toBe(false);
      expect(result["screenshotMediaOmitted"], frame).toBe(true);
      expect(String(result["screenshotMediaOmissionDetail"]), frame).toMatch(/frame/);
      await mount.close();
    }
    // Public frames, an empty page frame and a blank frame release the screenshot. A handle with allowedOrigins runs none of this code: the provider's own policy decides.
    for (const frames of [["https://example.test/", "https://ads.example.test/f"], ["https://example.test/", "about:blank"], ["https://example.test/"]]) {
      state.frames = frames;
      const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
      const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
      const result = await clickTool.execute({ ref: "e12", includeScreenshot: true }, context) as Record<string, unknown>;
      expect(result["screenshotDeliveredAsMedia"], frames.join(" ")).toBe(true);
      await mount.close();
    }
    expect(emitted).toHaveLength(3);
  });

  it("a screenshot is withheld when the page's frames cannot be read", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    state.screenshot = true;
    state.frames = undefined;
    const emitted: unknown[] = [];
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
    const result = await clickTool.execute({ ref: "e12", includeScreenshot: true }, { signal: new AbortController().signal, emitMedia: (parts: unknown) => { emitted.push(parts); return { accepted: true }; } } as never) as Record<string, unknown>;
    expect(emitted).toEqual([]);
    expect(result["screenshotMediaOmitted"]).toBe(true);
    await mount.close();
  });

  it("an explicit scope null, or any non-string scope, is treated as an absent scope: current_page", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const aggregate = mount.tools.find((tool) => tool.name === "browser_table_aggregate")!;
    const context = { signal: new AbortController().signal } as never;
    for (const scope of [null, 0, false, {}, []]) {
      state.aggregateInputs = [];
      state.indicatorFound = false;
      const result = await aggregate.execute({ groupByColumn: "status", scope }, context) as { complete: boolean };
      expect(state.aggregateInputs, JSON.stringify(scope)).toEqual([{ groupByColumn: "status", scope: "current_page" }]);
      expect(result.complete, JSON.stringify(scope)).toBe(false);
    }
    await mount.close();
  });

  it("a relative href is resolved against the live page: on a private page it is refused before the provider is called", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const read = mount.tools.find((tool) => tool.name === "browser_read_record")!;
    const context = { signal: new AbortController().signal } as never;
    for (const page of ["http://10.0.0.5/orders", "http://169.254.169.254/latest/"]) {
      state.pageUrl = page;
      await expect(Promise.resolve().then(() => read.execute({ href: "orders/7", fields: ["email"] }, context)), page).rejects.toThrow(/Refused, nothing was opened/);
      expect(providerCalls(), page).toEqual([]);
    }
    state.pageUrl = "https://example.test/orders";
    await read.execute({ href: "orders/7", fields: ["email"] }, context);
    expect(providerCalls().map((c) => c.name)).toEqual(["readRecord"]);
    await mount.close();
  });

  it("a frame that is present only while the screenshot is taken, or a result with no media sink, still withholds the pixels", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    state.screenshot = true;
    const emitted: unknown[] = [];
    const sink = { signal: new AbortController().signal, emitMedia: (parts: unknown) => { emitted.push(parts); return { accepted: true }; } } as never;
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
    // Before the call the page holds a private frame; after it the frame is gone.
    state.frameReads = [["https://example.test/", "http://127.0.0.1:8080/admin"], ["https://example.test/"]];
    const gone = await clickTool.execute({ ref: "e12", includeScreenshot: true }, sink) as Record<string, unknown>;
    expect(emitted).toEqual([]);
    expect(gone["screenshotMediaOmitted"]).toBe(true);
    // Without a media sink the provider returns the pixels in the result: a private frame removes them.
    state.frameReads = [];
    state.frames = ["https://example.test/", "http://169.254.169.254/"];
    const inline = await clickTool.execute({ ref: "e12", includeScreenshot: true }, { signal: new AbortController().signal } as never) as Record<string, unknown>;
    expect(inline["screenshot"]).toBeUndefined();
    expect(inline["screenshotMediaOmitted"]).toBe(true);
    expect(String(inline["screenshotMediaOmissionDetail"])).toMatch(/frame/);
    state.frames = ["https://example.test/"];
    const kept = await clickTool.execute({ ref: "e12", includeScreenshot: true }, { signal: new AbortController().signal } as never) as Record<string, unknown>;
    expect(kept["screenshot"]).toBe("AAAA");
    await mount.close();
  });

  it("the default browser asks the provider to refuse every request to a host outside the default reach, whatever its type; allowedOrigins leaves it to the provider's policy", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const deny = state.created.at(-1)!.options["denyRequestUrl"] as ((url: string) => boolean) | undefined;
    expect(typeof deny).toBe("function");
    for (const url of ["http://10.0.0.5:3000/render/a.png", "http://127.0.0.1/x", "http://localhost:8080/", "http://169.254.169.254/latest/meta-data/", "http://192.168.1.10/snapshot.jpg",
      "http://100.64.0.1/", "http://[::1]/", "http://[fd00::1]/", "http://[::ffff:7f00:1]/", "http://intranet/", "http://printer.local/", "http://db.internal/",
      "ws://10.0.0.5/socket", "wss://127.0.0.1/socket", "file:///etc/passwd", "ftp://example.test/x", "chrome://settings/"]) {
      expect(deny!(url), url).toBe(true);
    }
    for (const url of ["https://example.test/a.png", "http://93.184.216.34/", "wss://example.test/socket", "about:blank", "data:image/png;base64,AAAA", "blob:https://example.test/1b2c"]) {
      expect(deny!(url), url).toBe(false);
    }
    expect(deny!("not a url")).toBe(true);
    await mount.close();
    const listed = mountBrowser((await resolveBrowserOptions({ allowedOrigins: ["https://example.test"] }))!);
    expect(state.created.at(-1)!.options).not.toHaveProperty("denyRequestUrl");
    await listed.close();
  });

  it("deniedOrigins and blockIpLiterals pass through to the provider, with and without allowedOrigins, and the default private-host rules stay on", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const resolved = (await resolveBrowserOptions({ deniedOrigins: ["https://Bad.test", "*.Wild.test"], blockIpLiterals: true }))!;
    expect(resolved).toMatchObject({ deniedOrigins: ["*.wild.test", "https://bad.test"], blockIpLiterals: true });
    const open = mountBrowser(resolved);
    const options = state.created.at(-1)!.options;
    expect(options["deniedOrigins"]).toEqual(["*.wild.test", "https://bad.test"]);
    expect(options["blockIpLiterals"]).toBe(true);
    expect(options["refusePrivateAddresses"]).toBe(true);
    expect(options["denyRequestUrl"]).toBeTypeOf("function");
    expect(options).not.toHaveProperty("allowedOrigins");
    await open.close();
    const listed = mountBrowser((await resolveBrowserOptions({ allowedOrigins: ["https://good.test"], deniedOrigins: ["https://bad.test"] }))!);
    expect(state.created.at(-1)!.options).toMatchObject({ allowedOrigins: ["https://good.test"], deniedOrigins: ["https://bad.test"] });
    expect(state.created.at(-1)!.options).not.toHaveProperty("blockIpLiterals");
    await listed.close();
    const plain = mountBrowser((await resolveBrowserOptions(undefined))!);
    expect(state.created.at(-1)!.options).not.toHaveProperty("deniedOrigins");
    expect(state.created.at(-1)!.options).not.toHaveProperty("blockIpLiterals");
    await plain.close();
  });

  it("deniedOrigins and blockIpLiterals are validated when the handle is created", async () => {
    const { resolveBrowserOptions } = await import("./browser.js");
    await expect(resolveBrowserOptions({ deniedOrigins: ["https://bad.test/path"] })).rejects.toThrow("Browser denied origins must be exact credential-free HTTP(S) origins or *.host patterns.");
    await expect(resolveBrowserOptions({ deniedOrigins: "https://bad.test" as unknown as string[] })).rejects.toThrow("Browser denied origins must be an array");
    await expect(resolveBrowserOptions({ blockIpLiterals: "yes" as unknown as boolean })).rejects.toThrow("browser.blockIpLiterals must be a boolean");
    await expect(resolveBrowserOptions({ blockIpLiteral: true } as never)).rejects.toThrow('browser has an unknown option "blockIpLiteral"');
  });

  it("the default browser turns on private-address refusal at egress, and allowedOrigins leaves it off", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    expect(state.created.at(-1)!.options["refusePrivateAddresses"]).toBe(true);
    await mount.close();
    const listed = mountBrowser((await resolveBrowserOptions({ allowedOrigins: ["https://example.test"] }))!);
    expect(state.created.at(-1)!.options).not.toHaveProperty("refusePrivateAddresses");
    await listed.close();
  });

  it("a frame listing that is not an array, or a frames() or url() that throws, withholds the screenshot", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    state.screenshot = true;
    for (const fault of ["non-array", "throws", "url-throws"] as const) {
      state.framesFault = fault;
      const emitted: unknown[] = [];
      const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
      const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
      const result = await clickTool.execute({ ref: "e12", includeScreenshot: true }, { signal: new AbortController().signal, emitMedia: (parts: unknown) => { emitted.push(parts); return { accepted: true }; } } as never) as Record<string, unknown>;
      expect(emitted, fault).toEqual([]);
      expect(result["screenshotMediaOmitted"], fault).toBe(true);
      await mount.close();
    }
  });

  it("an about:srcdoc frame is released like about:blank, and a private frame nested under it still withholds the screenshot", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    state.screenshot = true;
    const ask = async (frames: string[]) => {
      state.frames = frames;
      const emitted: unknown[] = [];
      const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
      const clickTool = mount.tools.find((tool) => tool.name === "browser_click")!;
      await clickTool.execute({ ref: "e12", includeScreenshot: true }, { signal: new AbortController().signal, emitMedia: (parts: unknown) => { emitted.push(parts); return { accepted: true }; } } as never);
      await mount.close();
      return emitted.length;
    };
    expect(await ask(["https://example.test/", "about:srcdoc"])).toBe(1);
    expect(await ask(["https://example.test/", "about:srcdoc", "http://10.0.0.5/"])).toBe(0);
  });

  it("a relative href with no page url is judged on its host alone: a path stays, a protocol-relative private host is refused", async () => {
    state.available = true;
    const { mountBrowser, resolveBrowserOptions } = await import("./browser.js");
    const mount = mountBrowser((await resolveBrowserOptions(undefined))!);
    const read = mount.tools.find((tool) => tool.name === "browser_read_record")!;
    const context = { signal: new AbortController().signal } as never;
    state.currentUrl = "";
    for (const href of ["//10.0.0.5/orders", "\\\\127.0.0.1\\x"]) {
      await expect(Promise.resolve().then(() => read.execute({ href, fields: ["email"] }, context)), href).rejects.toThrow(/Refused, nothing was opened/);
    }
    expect(providerCalls()).toEqual([]);
    await read.execute({ href: "orders/7", fields: ["email"] }, context);
    expect(providerCalls().map((c) => c.name)).toEqual(["readRecord"]);
    await mount.close();
  });
});
