// `omega web` authenticates browser sessions with a one-time launch token exchanged for a URL-fragment
// session token sent via `x-omega-web-session` (never via `Set-Cookie` and never accepted as `Authorization: Bearer`).
// Every /api/ request needs that session; the Origin, Host, and Sec-Fetch-Site checks still apply on top.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createWebChatServer, webCommand, type WebChatServerHandle } from "./web-command.js";

interface Answer { readonly status: number; readonly body: string; readonly headers: Record<string, string | string[] | undefined> }

function raw(port: number, options: { readonly method: string; readonly path: string; readonly headers?: Record<string, string>; readonly body?: string }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: options.method, path: options.path, headers: options.headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const LOCAL = { host: "127.0.0.1" };
const chat = (message: string) => JSON.stringify({ message, sessionId: "token-test" });

/** The launch token of a handle's printed address. */
function launchToken(handle: WebChatServerHandle): string {
  const token = new URL(handle.launchUrl).searchParams.get("token");
  expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  return token!;
}

/** Exchanges the launch token as a browser would. */
async function exchange(handle: WebChatServerHandle, token = launchToken(handle)): Promise<Answer> {
  return raw(handle.port, { method: "GET", path: `/?token=${encodeURIComponent(token)}`, headers: LOCAL });
}

/** Extracts the session token from the 303 `Location: /#s=<token>` fragment. */
function fragmentSessionOf(answer: Answer): string {
  const loc = typeof answer.headers.location === "string" ? answer.headers.location : "";
  const match = /^\/#s=([A-Za-z0-9_-]{32,})$/.exec(loc);
  expect(match, `expected /#s=<token> redirect, got ${JSON.stringify(loc)}`).not.toBeNull();
  return match![1]!;
}

describe("omega web — per-start token", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await handle?.close();
    handle = undefined;
  });

  it("omega web refuses an API request without the session token (401) even from loopback", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    for (const [method, path] of [["GET", "/api/traces"], ["GET", "/api/tools"], ["GET", "/api/memory"], ["POST", "/api/chat"], ["POST", "/api/chat/stream"]] as const) {
      const answer = await raw(handle.port, { method, path, headers: LOCAL, ...(method === "POST" ? { body: chat("hello") } : {}) });
      expect(answer.status, `${method} ${path}`).toBe(401);
      expect(JSON.parse(answer.body)).toMatchObject({ error: "unauthorized" });
    }
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": "forged" } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, cookie: `omega_web_session_${String(handle.port)}=forged` } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, authorization: "Bearer forged" } })).status).toBe(401);
  });

  it("exchanges the one-time launch token for a URL-fragment session with zero Set-Cookie, refuses Cookie/Bearer replays, and hides all session material from unauthenticated GET /", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    expect(handle.launchUrl.startsWith(`${handle.url}/?token=`)).toBe(true);

    // Unauthenticated GET / leaks no session secret, no path scope, and sets no cookie.
    const unauthPage = await raw(handle.port, { method: "GET", path: "/", headers: LOCAL });
    expect(unauthPage.status).toBe(200);
    expect(unauthPage.headers["set-cookie"]).toBeUndefined();
    expect(unauthPage.headers["cache-control"]).toBe("no-store");
    expect(unauthPage.headers["referrer-policy"]).toBe("no-referrer");
    expect(unauthPage.body).not.toContain("API_PREFIX");
    expect(unauthPage.body).not.toContain("/api/s/");
    expect(unauthPage.body).not.toContain(launchToken(handle));
    expect(unauthPage.body).toContain("x-omega-web-session");
    expect(unauthPage.body).toContain('credentials = "omit"');

    // Launch exchange delivers session via URL fragment and NEVER sets a browser cookie.
    const exchanged = await exchange(handle);
    expect(exchanged.status).toBe(303);
    expect(exchanged.headers["set-cookie"]).toBeUndefined();
    expect(exchanged.headers["cache-control"]).toBe("no-store");
    expect(exchanged.headers["referrer-policy"]).toBe("no-referrer");
    const sessionValue = fragmentSessionOf(exchanged);
    expect(sessionValue).not.toContain(launchToken(handle));

    // Re-fetching GET / still leaks neither the launch token nor the minted session token.
    const pageAfter = await raw(handle.port, { method: "GET", path: "/", headers: LOCAL });
    expect(pageAfter.status).toBe(200);
    expect(pageAfter.headers["set-cookie"]).toBeUndefined();
    expect(pageAfter.body).not.toContain(sessionValue);

    // Browser session token is refused as Cookie and as Authorization: Bearer.
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, cookie: `omega_web_session_${String(handle.port)}=${sessionValue}` } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, authorization: `Bearer ${sessionValue}` } })).status).toBe(401);
    // Programmatic handle cookie value replayed as Authorization: Bearer is also refused.
    const handleCookieValue = handle.cookie.split("=")[1]!;
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, authorization: `Bearer ${handleCookieValue}` } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": handleCookieValue } })).status).toBe(401);

    // Browser session token works in `x-omega-web-session`.
    const answer = await raw(handle.port, {
      method: "POST",
      path: "/api/chat",
      headers: { ...LOCAL, "x-omega-web-session": sessionValue, "content-type": "application/json" },
      body: chat("hello")
    });
    expect(answer.status).toBe(200);
    expect((JSON.parse(answer.body) as { reply: string }).reply).toContain("Echo: hello");

    // Cross-port / cross-site Sec-Fetch-Site is refused on API calls.
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": sessionValue, "sec-fetch-site": "same-site" } })).status).toBe(403);
    // The programmatic handle cookie works on /api/* (never set in browser responses).
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, cookie: handle.cookie } })).status).toBe(200);
  });

  it("a sibling 127.0.0.1 server on another port cannot harvest a session cookie or learn any API prefix from GET /", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const siblingCookies: Array<string | undefined> = [];
    const sibling = createServer((req, res) => {
      siblingCookies.push(req.headers.cookie);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("sibling");
    });
    await new Promise<void>((resolve) => sibling.listen(0, "127.0.0.1", () => resolve()));
    const siblingPort = (sibling.address() as AddressInfo).port;
    try {
      // Simulate a browser cookie jar for host 127.0.0.1 across all ports.
      const hostCookieJar: string[] = [];
      const recordSetCookies = (answer: Answer) => {
        for (const sc of [answer.headers["set-cookie"] ?? []].flat()) {
          hostCookieJar.push(sc.split(";")[0]!);
        }
      };

      // Browser exchanges launch URL and loads `/`.
      const exchanged = await exchange(handle);
      recordSetCookies(exchanged);
      const loaded = await raw(handle.port, { method: "GET", path: "/", headers: LOCAL });
      recordSetCookies(loaded);

      // Browser visits a sibling server on 127.0.0.1:<other>; host cookie jar has zero cookies to send.
      expect(hostCookieJar).toEqual([]);
      const siblingResp = await raw(siblingPort, {
        method: "GET",
        path: "/api/traces",
        headers: { host: `127.0.0.1:${String(siblingPort)}`, ...(hostCookieJar.length > 0 ? { cookie: hostCookieJar.join("; ") } : {}) }
      });
      expect(siblingResp.status).toBe(200);
      expect(siblingCookies).toEqual([undefined]);

      // Sibling scraping unauthenticated GET / on omega web learns no scope or session secret.
      const scraped = await raw(handle.port, { method: "GET", path: "/", headers: LOCAL });
      expect(scraped.body).not.toMatch(/\/api\/s\/[A-Za-z0-9_-]+/);
      expect(scraped.body).not.toContain(fragmentSessionOf(exchanged));
    } finally {
      await new Promise<void>((resolve) => sibling.close(() => resolve()));
    }
  });

  it("browser fragment session expires after 8 hours", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    handle = await createWebChatServer({ backend: "echo" });
    const sessionValue = fragmentSessionOf(await exchange(handle));
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": sessionValue } })).status).toBe(200);
    vi.setSystemTime(Date.now() + 8 * 60 * 60_000 + 1_000);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": sessionValue } })).status).toBe(401);
  });

  it("a wrong or reused one-time token is refused", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    // Under a foreign Host the exchange is refused by the Host check and does not spend the token.
    expect((await raw(handle.port, { method: "GET", path: `/?token=${launchToken(handle)}`, headers: { host: "evil.example" } })).status).toBe(403);
    const wrong = await exchange(handle, "x".repeat(43));
    expect(wrong.status).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect((await exchange(handle)).status).toBe(303);
    const reused = await exchange(handle);
    expect(reused.status).toBe(403);
    expect(JSON.parse(reused.body)).toEqual({ error: "forbidden", reason: "this address was already used or has expired; press Enter in the terminal that runs omega web for a new one (with --token-file: send it SIGUSR2)" });
    expect(reused.headers["set-cookie"]).toBeUndefined();
  });

  it("the public docs quote the answer to a used address word for word", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    await exchange(handle);
    const { reason } = JSON.parse((await exchange(handle)).body) as { reason: string };
    const docs = fileURLToPath(new URL("../../../docs/public-docs/", import.meta.url));
    const quotes: string[] = [];
    for (const page of readdirSync(docs, { recursive: true, encoding: "utf8" })) {
      // A release page keeps the words of its own release.
      if (!page.endsWith(".md") || page.startsWith("releases")) continue;
      for (const [, quoted] of readFileSync(`${docs}${page}`, "utf8").matchAll(/`(this address was already used[^`]*)`/g)) quotes.push(`${page}: ${quoted!}`);
    }
    expect(quotes).toEqual([`get-started/see-your-run.md: ${reason}`]);
  });

  it("the running server gives a new address: the last one stops working, open pages stay logged in and chats go on", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const traces = async (session: string) => raw(handle!.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": session } });
    const first = fragmentSessionOf(await exchange(handle));
    await raw(handle.port, { method: "POST", path: "/api/chat", headers: { ...LOCAL, "x-omega-web-session": first }, body: chat("before the new address") });

    const unopened = new URL(handle.newLaunchUrl()).searchParams.get("token")!;
    const next = new URL(handle.newLaunchUrl()).searchParams.get("token")!;
    expect(new Set([launchToken(handle), unopened, next]).size).toBe(3);
    for (const dead of [launchToken(handle), unopened]) expect((await exchange(handle, dead)).status).toBe(403);
    const second = fragmentSessionOf(await exchange(handle, next));
    expect((await exchange(handle, next)).status, "the new address also works once").toBe(403);
    for (const session of [first, second]) {
      const answer = await traces(session);
      expect(answer.status).toBe(200);
      expect(answer.body).toContain("before the new address");
    }
  });

  it("a new address has its own 10 minutes, and the number of logins is bounded", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    handle = await createWebChatServer({ backend: "echo" });
    const first = fragmentSessionOf(await exchange(handle));
    vi.setSystemTime(Date.now() + 60 * 60_000);
    const late = new URL(handle.newLaunchUrl()).searchParams.get("token")!;
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect((await exchange(handle, late)).status).toBe(303);
    const expired = new URL(handle.newLaunchUrl()).searchParams.get("token")!;
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
    expect((await exchange(handle, expired)).status).toBe(403);
    let last = "";
    for (let i = 0; i < 16; i += 1) last = fragmentSessionOf(await exchange(handle, new URL(handle.newLaunchUrl()).searchParams.get("token")!));
    const status = async (session: string) => (await raw(handle!.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, "x-omega-web-session": session } })).status;
    expect(await status(first)).toBe(401);
    expect(await status(last)).toBe(200);
  });

  it("the Origin and Host checks still apply", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const headers: Record<string, string> = { "content-type": "text/plain", ...(typeof handle.cookie === "string" ? { cookie: handle.cookie } : {}) };
    const crossSite = await raw(handle.port, { method: "POST", path: "/api/chat", headers: { ...headers, ...LOCAL, origin: "https://evil.example" }, body: chat("x") });
    expect(crossSite.status).toBe(403);
    const rebound = await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...headers, host: "evil.example" } });
    expect(rebound.status).toBe(403);
  });

  it("the token never appears in logs or error bodies", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const writeOut = process.stdout.write, writeErr = process.stderr.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    try {
      done = webCommand(["--backend", "echo", "--port", "0"]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      process.stderr.write = writeErr;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const printed = /running at (http:\/\/\S+)/.exec(out.join(""))?.[1];
      expect(printed).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]{32,}$/);
      const url = new URL(printed!);
      const token = url.searchParams.get("token")!;
      const port = Number(url.port);
      const bodies = [
        await raw(port, { method: "GET", path: "/api/traces", headers: LOCAL }),
        await raw(port, { method: "GET", path: `/?token=${token}x`, headers: LOCAL }),
        await raw(port, { method: "GET", path: `/api/traces?token=${token}`, headers: LOCAL })
      ];
      const exchanged = await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL });
      const session = fragmentSessionOf(exchanged);
      bodies.push(await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL }));
      bodies.push(await raw(port, { method: "POST", path: "/api/chat", headers: { ...LOCAL, "x-omega-web-session": session, origin: "https://evil.example" }, body: chat("x") }));
      for (const answer of bodies) {
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(answer.body).not.toContain(token);
        expect(answer.body).not.toContain(session);
      }
      expect(err.join("")).not.toContain(token);
      expect(out.join("") + err.join("")).not.toContain(session);
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
    }
  });
});

describe("omega web --allow-remote: cookie-free fragment session, one-time address, boot warning", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await handle?.close();
    handle = undefined;
  });

  it("never sets Set-Cookie over plain HTTP or proxied HTTPS, and always delivers the session in the no-store URL fragment", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const plain = await exchange(handle);
    expect(plain.status).toBe(303);
    expect(plain.headers["set-cookie"]).toBeUndefined();
    expect(plain.headers["cache-control"]).toBe("no-store");
    expect(plain.headers["referrer-policy"]).toBe("no-referrer");
    expect(fragmentSessionOf(plain)).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    await handle.close();

    handle = await createWebChatServer({ backend: "echo" });
    const proxied = await raw(handle.port, { method: "GET", path: `/?token=${launchToken(handle)}`, headers: { ...LOCAL, "x-forwarded-proto": "https" } });
    expect(proxied.status).toBe(303);
    expect(proxied.headers["set-cookie"]).toBeUndefined();
    expect(proxied.headers["cache-control"]).toBe("no-store");
    expect(fragmentSessionOf(proxied)).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  });

  it("the one-time address expires after 10 minutes: a fixed 403, no cookie, and the token is not spent by a wrong one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    handle = await createWebChatServer({ backend: "echo" });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    const stillGood = await exchange(handle);
    expect(stillGood.status).toBe(303);
    await handle.close();
    handle = await createWebChatServer({ backend: "echo" });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
    const late = await exchange(handle);
    expect(late.status).toBe(403);
    expect(JSON.parse(late.body)).toEqual({ error: "forbidden", reason: "this address was already used or has expired; press Enter in the terminal that runs omega web for a new one (with --token-file: send it SIGUSR2)" });
    expect(late.headers["set-cookie"]).toBeUndefined();
    expect(late.body).not.toContain(launchToken(handle));
  });

  it("--allow-remote prints ONE value-free warning that there is no TLS here, and no address or token", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const writeOut = process.stdout.write, writeErr = process.stderr.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    try {
      done = webCommand(["--backend", "echo", "--port", "0", "--host", "0.0.0.0", "--allow-remote"]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      process.stderr.write = writeErr;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const printed = /running at (http:\/\/\S+)/.exec(out.join(""))?.[1];
      const token = new URL(printed!).searchParams.get("token")!;
      const warnings = err.join("").split("\n").filter((line) => /^warning:/.test(line.trim()));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/no TLS/i);
      expect(warnings[0]).toMatch(/TLS-terminating proxy/);
      expect(warnings[0]).not.toContain(token);
      expect(warnings[0]).not.toContain("0.0.0.0");
      expect(err.join("")).not.toContain(token);
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
    }
  });

  it("DX-02: redacts ?token=... from non-TTY stdout and supports --token-file (mode 0600)", async () => {
    const { mkdtempSync, readFileSync, rmSync, statSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "omega-web-tokfile-"));
    const tokenFile = path.join(dir, "launch.token");
    const out: string[] = [];
    const writeOut = process.stdout.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    const beforeRenewal = process.listeners("SIGUSR2");
    const renewals = () => process.listeners("SIGUSR2").filter((one) => !beforeRenewal.includes(one));
    try {
      done = webCommand(["--backend", "echo", "--port", "0", "--token-file", tokenFile]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const stdout = out.join("");
      expect(stdout).not.toContain("?token=");
      expect(stdout).toContain("not a terminal");
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(stdout).not.toContain(token);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      const printed = /running at (http:\/\/\S+)/.exec(stdout)?.[1];
      expect(printed).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const port = Number(new URL(printed!).port);
      const exchanged = await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL });
      expect(exchanged.status).toBe(303);
      expect(exchanged.headers["set-cookie"]).toBeUndefined();
      expect(fragmentSessionOf(exchanged)).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      if (process.platform !== "win32") {
        expect(renewals()).toHaveLength(1);
        (renewals()[0] as (signal: string) => void)("SIGUSR2");
        const renewed = readFileSync(tokenFile, "utf8").trim();
        expect(renewed).not.toBe(token);
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
        expect((await raw(port, { method: "GET", path: `/?token=${renewed}`, headers: LOCAL })).status).toBe(303);
      }
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
      expect(renewals()).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
