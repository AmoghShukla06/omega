// browser.allowedOrigins, browser.deniedOrigins and browser.blockIpLiterals in the chat config: how they are read,
// merged with the project's config, shown by /browser, and handed to the interactive chat's browser tools.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createBrowserSlashCommands, runBrowserStatus } from "./browser-surface.js";
import { browserCdpEndpointFromConfig, browserOriginPolicyFromConfig, describeBrowserOriginPolicy, surfaceBrowserOriginPolicy } from "./browser-origin-policy.js";
import { loadChatConfigWithDiagnostics, mergeChatConfigs, pickChatConfig, projectChatConfigPath } from "./config.js";
import type { ChatCommandIo } from "./types.js";

function capture(): { io: ChatCommandIo; text: () => string } {
  const buffer: string[] = [];
  return { io: { stdout: { write: (v: string) => (buffer.push(v), true) } }, text: () => buffer.join("") };
}

const POLICY = { allowedOrigins: ["https://docs.example.test"], deniedOrigins: ["https://ads.example.test", "*.tracker.test"], blockIpLiterals: true } as const;

describe("browser policy in the chat config", () => {
  const dirs: string[] = [];

  it("reads a managed-browser CDP endpoint", () => {
    expect(pickChatConfig({ browser: { cdpEndpoint: "http://127.0.0.1:9222" } }).browser).toEqual({
      cdpEndpoint: "http://127.0.0.1:9222"
    });
  });

  it("does not let a project config select a running browser profile", () => {
    const merged = mergeChatConfigs(
      pickChatConfig({ browser: { cdpEndpoint: "http://user:9222" } }),
      pickChatConfig({ browser: { cdpEndpoint: "http://project:9222", deniedOrigins: ["https://ads.test"] } })
    );
    expect(merged.config.browser).toEqual({ cdpEndpoint: "http://user:9222", deniedOrigins: ["https://ads.test"] });
    expect(merged.diagnostics.map((diagnostic) => diagnostic.path)).toContain("browser.cdpEndpoint");
  });
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("reads browser.allowedOrigins, browser.deniedOrigins and browser.blockIpLiterals, nested under chat or at the top", () => {
    const expected = { allowedOrigins: [...POLICY.allowedOrigins], deniedOrigins: [...POLICY.deniedOrigins], blockIpLiterals: true };
    expect(pickChatConfig({ chat: { browser: POLICY } }).browser).toEqual(expected);
    expect(pickChatConfig({ browser: POLICY }).browser).toEqual(expected);
    expect(pickChatConfig({ browser: { deniedOrigins: ["https://a.test"] } }).browser).toEqual({ deniedOrigins: ["https://a.test"] });
    expect(pickChatConfig({ browser: {} }).browser).toBeUndefined();
    expect(pickChatConfig({ model: "x" }).browser).toBeUndefined();
  });

  it("a malformed entry stays malformed so the provider refuses it, instead of being dropped", () => {
    const picked = pickChatConfig({ browser: { allowedOrigins: "https://a.test", deniedOrigins: ["https://a.test", 7], blockIpLiterals: "yes" } }).browser!;
    expect(picked.allowedOrigins).toEqual([""]);
    expect(picked.deniedOrigins).toEqual(["https://a.test", ""]);
    expect(picked.blockIpLiterals).toBe(true);
  });

  it("loads from the project config file", () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-policy-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-policy-home-"));
    dirs.push(workspace, home);
    const file = projectChatConfigPath(workspace);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ browser: POLICY }));
    const loaded = loadChatConfigWithDiagnostics(workspace, { OMEGA_HOME: home }, { migrate: false });
    expect(loaded.config.browser).toEqual({ allowedOrigins: [...POLICY.allowedOrigins], deniedOrigins: [...POLICY.deniedOrigins], blockIpLiterals: true });
  });

  it("a project config can narrow the user's policy and cannot widen it", () => {
    const user = { browser: { allowedOrigins: ["https://a.test", "https://b.test"], deniedOrigins: ["https://x.test"], blockIpLiterals: true } };
    const project = { browser: { allowedOrigins: ["https://b.test", "https://c.test"], deniedOrigins: ["https://y.test"], blockIpLiterals: false } };
    const merged = mergeChatConfigs(pickChatConfig(user), pickChatConfig(project));
    expect(merged.config.browser).toEqual({ allowedOrigins: ["https://b.test"], deniedOrigins: ["https://x.test", "https://y.test"], blockIpLiterals: true });
    expect(merged.diagnostics.filter((d) => d.code === "safety-floor").map((d) => d.path).sort()).toEqual(["browser.allowedOrigins", "browser.blockIpLiterals"]);
    const projectOnly = mergeChatConfigs({}, pickChatConfig(project));
    expect(projectOnly.config.browser).toEqual({ allowedOrigins: ["https://b.test", "https://c.test"], deniedOrigins: ["https://y.test"], blockIpLiterals: false });
  });
});

describe("browserOriginPolicyFromConfig and /browser", () => {
  it("resolves the configured CDP endpoint before the environment", () => {
    expect(browserCdpEndpointFromConfig({ browser: { cdpEndpoint: " http://configured:9222 " } }, {
      OMEGA_BROWSER_CDP_ENDPOINT: "http://environment:9222"
    })).toBe("http://configured:9222");
    expect(browserCdpEndpointFromConfig({}, { OMEGA_BROWSER_CDP_ENDPOINT: " http://environment:9222 " })).toBe("http://environment:9222");
  });

  it("fills the defaults: no allow list, nothing denied, IP literals not blocked", () => {
    expect(browserOriginPolicyFromConfig({})).toEqual({ allowedOrigins: null, deniedOrigins: [], blockIpLiterals: false });
    expect(browserOriginPolicyFromConfig({ browser: POLICY })).toEqual({ allowedOrigins: [...POLICY.allowedOrigins], deniedOrigins: [...POLICY.deniedOrigins], blockIpLiterals: true });
  });

  it("describes the active policy in one line each", () => {
    expect(describeBrowserOriginPolicy({ allowedOrigins: null, deniedOrigins: [], blockIpLiterals: false })).toEqual([
      "  Allowed origins: any http(s) origin",
      "  Denied origins: none",
      "  IP literals: allowed"
    ]);
    expect(describeBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: POLICY }))).toEqual([
      "  Allowed origins: https://docs.example.test",
      "  Denied origins: https://ads.example.test, *.tracker.test",
      "  IP literals: blocked"
    ]);
  });

  it("/browser prints the policy lines and carries it in --json", () => {
    const out = capture();
    runBrowserStatus(out.io, "/browser", false, undefined, undefined, undefined, browserOriginPolicyFromConfig({ browser: POLICY }));
    for (const line of describeBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: POLICY }))) expect(out.text()).toContain(`${line}\n`);
    const json = capture();
    runBrowserStatus(json.io, "/browser --json", false, undefined, undefined, undefined, browserOriginPolicyFromConfig({ browser: POLICY }));
    expect(JSON.parse(json.text()).browser.originPolicy).toEqual({ allowedOrigins: [...POLICY.allowedOrigins], deniedOrigins: [...POLICY.deniedOrigins], blockIpLiterals: true });
  });

  it("the /browser command reads the policy from the session", async () => {
    const out = capture();
    const [command] = createBrowserSlashCommands({ io: out.io, json: false, getOriginPolicy: () => browserOriginPolicyFromConfig({ browser: POLICY }) });
    await command!.run("/browser", {} as never);
    expect(out.text()).toContain("  Denied origins: https://ads.example.test, *.tracker.test\n");
    expect(out.text()).toContain("  IP literals: blocked\n");
  });
});

describe("surfaceBrowserOriginPolicy", () => {
  it("is unrestricted when the config sets nothing", () => {
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({}))).toEqual({ kind: "unrestricted" });
  });

  it("is an allowlist, with its origins, when only an allow list is set (an empty one refuses everything)", () => {
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: { allowedOrigins: ["https://docs.example.test"] } }))).toEqual({
      kind: "allowlist",
      origins: ["https://docs.example.test"]
    });
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: { allowedOrigins: [] } }))).toEqual({ kind: "allowlist", origins: [] });
  });

  it("is restricted, as counts and a flag, once a deny list or the IP-literal block is set", () => {
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: POLICY }))).toEqual({
      kind: "restricted",
      allowedOriginCount: 1,
      deniedOriginCount: 2,
      ipLiteralsBlocked: true
    });
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: { deniedOrigins: ["https://ads.example.test"] } }))).toEqual({
      kind: "restricted",
      allowedOriginCount: null,
      deniedOriginCount: 1,
      ipLiteralsBlocked: false
    });
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: { blockIpLiterals: true } }))).toEqual({
      kind: "restricted",
      allowedOriginCount: null,
      deniedOriginCount: 0,
      ipLiteralsBlocked: true
    });
  });

  it("names no origin of a restricted policy", () => {
    const text = JSON.stringify(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig({ browser: POLICY })));
    expect(text).not.toContain("example.test");
    expect(text).not.toContain("tracker");
  });

  it("is the policy the project file leaves after it narrows the user's", () => {
    const user = pickChatConfig({ browser: { allowedOrigins: ["https://a.test", "https://b.test"], blockIpLiterals: true } });
    const project = pickChatConfig({ browser: { allowedOrigins: ["https://b.test", "https://c.test"], deniedOrigins: ["https://y.test"], blockIpLiterals: false } });
    const merged = mergeChatConfigs(user, project).config;
    expect(surfaceBrowserOriginPolicy(browserOriginPolicyFromConfig(merged))).toEqual({
      kind: "restricted",
      allowedOriginCount: 1,
      deniedOriginCount: 1,
      ipLiteralsBlocked: true
    });
  });
});
