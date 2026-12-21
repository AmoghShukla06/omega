// Registry aliases and checkout-only guidance. Default URLs are intercepted before fetch;
// the fixture serves data only on 127.0.0.1. No installed-package runner is claimed here.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand, hubUsage } from "./hub-command.js";
import { captureIo, loopbackOnly, REPO_ROOT, tempHub } from "./hub-test-support.js";
import { DEFAULT_REGISTRY, writeLogin } from "./registry/config.js";
import { FakeRegistry, TEST_TOKEN } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const hub = tempHub(["first-agent", "mcp-notes-agent"]);
  cleanups.push(() => { makeWritable(hub.root); hub.cleanup(); });
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  for (const id of ["first-agent", "mcp-notes-agent"]) registry.approve(path.join(hub.hubDir, id), { version: "1.0.0" });
  const home = path.join(hub.root, "home");
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = {
    HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache")
  };
  const requests: URL[] = [];
  const ioFor = (expected = DEFAULT_REGISTRY, repoRoot = hub.work) => captureIo({
    cwd: hub.work, repoRoot, env,
    fetch: (async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const base = new URL(expected);
      // Bundle URLs are supplied by FakeRegistry and are already loopback.
      if (url.origin === new URL(registry.url).origin) return loopbackOnly(input, init);
      if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/`)) throw new Error("unexpected registry request");
      requests.push(url);
      return loopbackOnly(`${registry.url}${url.pathname.slice(base.pathname.length)}${url.search}`, init);
    }) as typeof fetch
  });
  return { hub, env, registry, requests, ioFor };
}

describe.each(["show", "add"])("omega hub %s registry target", (sub) => {
  it.each(["future-agi/first-agent", "future-agi/first-agent@1.0.0", "hub:future-agi/first-agent@1.0.0"])("resolves %s through the default without a checkout", async (target) => {
    const { hub, requests, ioFor } = await setup();
    const { io, text } = ioFor();
    expect(await hubCommand([sub, target], io)).toBe(0);
    expect(text()).toContain("hub:future-agi/first-agent@1.0.0");
    expect(requests.some((url) => url.href.startsWith(`${DEFAULT_REGISTRY}/entries/`))).toBe(true);
    if (sub === "add") {
      const lock = JSON.parse(readFileSync(path.join(hub.work, ".omega", "hub.lock.json"), "utf8"));
      expect(lock.entries["first-agent"]).toMatchObject({ registry: DEFAULT_REGISTRY, version: "1.0.0" });
    }
  });

  it("uses the registry target even when a checkout is available", async () => {
    const { requests, ioFor } = await setup();
    const { io } = ioFor(DEFAULT_REGISTRY, REPO_ROOT);
    expect(await hubCommand([sub, "future-agi/first-agent"], io)).toBe(0);
    expect(requests.some((url) => url.href.startsWith(`${DEFAULT_REGISTRY}/entries/`))).toBe(true);
  });

  it("rejects an invalid registry version before fetching", async () => {
    const { registry, ioFor } = await setup();
    expect(await hubCommand([sub, "future-agi/first-agent@latest"], ioFor().io)).toBe(2);
    expect(registry.requests).toEqual([]);
  });

  it.each(["flag", "inline", "env", "login"])("honors %s selection for a bare registry target", async (source) => {
    const { env, registry, ioFor } = await setup();
    const unused = "http://127.0.0.1:9/omega-hub/v1";
    writeLogin(env, { registry: source === "login" ? registry.url : unused, token: TEST_TOKEN });
    if (source !== "login") env.OMEGA_HUB_REGISTRY = source === "env" ? registry.url : unused;
    const flags = source === "flag" ? ["--registry", registry.url] : source === "inline" ? [`--registry=${registry.url}`] : [];
    const { io } = ioFor(registry.url);
    expect(await hubCommand([sub, ...flags, "future-agi/first-agent@1.0.0"], io)).toBe(0);
    expect(registry.requests.some((request) => request.path.includes("/entries/future-agi/first-agent"))).toBe(true);
    expect(registry.requests.every((request) => request.headers["x-omega-hub-token"] === undefined)).toBe(true);
  });

  it.each([[], ["--local"], ["--from", "checkout"]].map((flags) => ({ flags })))("keeps a checkout id local with flags $flags", async ({ flags }) => {
    const { hub, env, registry } = await setup();
    const { io, text } = captureIo({
      cwd: hub.work, repoRoot: REPO_ROOT, env: { ...env, OMEGA_HUB_DIR: hub.hubDir, OMEGA_HUB_REGISTRY: registry.url },
      fetch: (async () => { throw new Error("local IDs must not fetch"); }) as typeof fetch
    });
    expect(await hubCommand([sub, "first-agent", ...flags], io)).toBe(0);
    expect(text()).toContain("first-agent");
    expect(registry.requests).toEqual([]);
  });

  it("does not reinterpret an existing relative folder as a registry target", async () => {
    const { hub, env, registry } = await setup();
    mkdirSync(path.join(hub.work, "future-agi", "first-agent"), { recursive: true });
    const { io } = captureIo({ cwd: hub.work, repoRoot: REPO_ROOT, env: { ...env, OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand([sub, "future-agi/first-agent"], io)).toBe(3);
    expect(registry.requests).toEqual([]);
  });

  it.each([["--local"], ["--from", "checkout"]].map((flags) => ({ flags })))("does not fetch a bare registry target with explicit local source $flags", async ({ flags }) => {
    const { registry, ioFor } = await setup();
    const { io } = ioFor();
    expect(await hubCommand([sub, "future-agi/first-agent", ...flags], io)).toBe(2);
    expect(registry.requests).toEqual([]);
  });
});

describe("checkout-only command guidance", () => {
  it.each([
    ["new", "my-agent"], ["check", "--all"], ["index", "--out", "catalog.json"],
    ["run", "first-agent"], ["run", "hub:future-agi/first-agent"], ["publish", "."],
    ["list", "--local"], ["search", "first", "--local"], ["show", "first-agent"], ["add", "first-agent"]
  ])("names the command and checkout-free forms for %j", async (...args) => {
    const { env, registry, ioFor } = await setup();
    env.OMEGA_HUB_TOKEN = TEST_TOKEN;
    const { io, text } = ioFor();
    expect(await hubCommand(args, io)).toBe(2);
    expect(text()).toContain(`omega hub ${args[0]}:`);
    expect(text()).toContain("requires an Omega checkout");
    expect(text()).toContain("omega hub list");
    expect(text()).toContain("omega hub show hub:<publisher>/<name>");
    expect(text()).toContain("omega hub add hub:<publisher>/<name>");
    expect(text()).toContain("omega hub new <id> --from hub:<publisher>/<name>");
    expect(text()).not.toContain("Clone the repository");
    expect(registry.requests).toEqual([]);
  });

  it("leads help with local/GitHub usage and keeps registry options accurate", () => {
    const usage = hubUsage();
    expect(usage).toContain(DEFAULT_REGISTRY);
    expect(usage).toContain("omega hub run <id> [--from src]");
    expect(usage).not.toContain("registry by default");
    expect(usage.indexOf("Checkout and GitHub sources")).toBeLessThan(usage.indexOf("Hosted Hub registry"));
  });
});

describe("registry next steps", () => {
  it("normalizes the positional target without rewriting an identical --dir value", async () => {
    const { hub, ioFor } = await setup();
    const target = "future-agi/first-agent";
    expect(await hubCommand(["add", "--dir", target, target], ioFor().io)).toBe(0);
    expect(existsSync(path.join(hub.work, target, "main.mjs"))).toBe(true);
  });

  it("does not mistake a --dir value for a registry target", async () => {
    const { hub, env, registry } = await setup();
    const { io } = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["add", "--dir", "future-agi/first-agent", "first-agent"], io)).toBe(0);
    expect(registry.requests).toEqual([]);
  });

  it.each([
    ["hub:future-agi/first-agent", "2.0.0"],
    ["hub:future-agi/first-agent@1.0.0", "1.0.0"],
    ["hub:future-agi/first-agent@2.0.0", "2.0.0"]
  ])("pins the checkout run suggestion to the version shown for %s", async (target, version) => {
    const { hub, registry, ioFor } = await setup();
    registry.approve(path.join(hub.hubDir, "first-agent"), { version: "2.0.0" });
    const { io, text } = ioFor();
    expect(await hubCommand(["show", target], io)).toBe(0);
    expect(text().split("\n")).toContain(`Run from an Omega checkout's CLI: omega hub run hub:future-agi/first-agent@${version}`);
  });

  it("uses the registry run hint for --install with no installation manifest", async () => {
    const { ioFor } = await setup();
    const { io, text } = ioFor();
    expect(await hubCommand(["add", "hub:future-agi/first-agent", "--install"], io)).toBe(0);
    expect(text()).toContain("Next: omega hub run hub:future-agi/first-agent, from an Omega checkout's CLI");
    expect(text()).not.toContain("Run it with omega hub run first-agent");
  });

  it("keeps MCP registration refused when the checkout runner is absent", async () => {
    const { hub, ioFor } = await setup();
    const calls: string[][] = [];
    const { io, text } = ioFor();
    expect(await hubCommand(["add", "hub:future-agi/mcp-notes-agent", "--install"], {
      ...io, delegates: { mcp: async (args) => { calls.push(args); return 0; } }
    })).toBe(2);
    expect(text()).toContain("The files are copied; nothing was registered.");
    expect(existsSync(path.join(hub.work, "mcp-notes-agent", "omega.hub.json"))).toBe(true);
    expect(calls).toEqual([]);
  });
});
