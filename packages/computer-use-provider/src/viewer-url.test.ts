import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CommandResult } from "./command-runner.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { openVncViewer } from "./vnc-tunnel.js";
import { get, nextData, portIsOpen, readPage, webSocket, maskedBinary } from "./viewer.test-support.js";

const GONE_SENTENCE = "This viewer link was already used or has expired, so reloading it will not reconnect. Ask your code or the agent for a new viewer link.";

/** A stand-in for `docker`: `docker exec --interactive <container> socat - TCP:...` becomes `cat`, so the tunnel echoes what it is sent. */
let toolDirectory: string;
let fakeDocker: string;
const opened: ComputerViewerEndpoint[] = [];

beforeEach(() => {
  toolDirectory = mkdtempSync(join(tmpdir(), "omega-viewer-url-"));
  fakeDocker = join(toolDirectory, "docker");
  writeFileSync(fakeDocker, "#!/bin/sh\nexec cat\n");
  chmodSync(fakeDocker, 0o755);
});

afterEach(async () => {
  for (const endpoint of opened.splice(0)) await endpoint.close();
  rmSync(toolDirectory, { recursive: true, force: true });
});

function desktop() {
  const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  const stored: CommandResult = { ...ok, stdout: new TextEncoder().encode("/tmp/omega-vnc.Zz9\n") };
  return { docker: fakeDocker, container: "c", exec: async (argv: readonly string[]) => (argv.includes("omega-vnc-passwd") ? stored : ok) };
}

async function openViewer(): Promise<ComputerViewerEndpoint & { url: string }> {
  const endpoint = await openVncViewer(desktop());
  opened.push(endpoint);
  expect(endpoint.url).toBeDefined();
  return endpoint as ComputerViewerEndpoint & { url: string };
}

describe("the viewer URL", () => {
  it("is an http://127.0.0.1:<port>/v/<token> address with a token of at least 128 random bits and no VNC password in it", async () => {
    const endpoint = await openViewer();
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/v\/([A-Za-z0-9_-]+)$/u.exec(endpoint.url);
    expect(match).not.toBeNull();
    expect(Buffer.from(match![2]!, "base64url").length).toBeGreaterThanOrEqual(16);
    expect(endpoint.url).not.toContain(endpoint.password);
    expect(Number(match![1])).not.toBe(endpoint.port);
    const other = await openViewer().catch(() => undefined);
    if (other !== undefined) expect(other.url.split("/v/")[1]).not.toBe(match![2]);
  });

  it("serves the page once, with the password in the answer and not in the address, then refuses the same address", async () => {
    const endpoint = await openViewer();
    const first = await get(endpoint.url);
    expect(first.status).toBe(200);
    expect(readPage(first.body).password).toBe(endpoint.password);
    expect(first.body).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/u);
    const second = await get(endpoint.url);
    expect(second.status).toBe(404);
    expect(second.body).not.toContain(endpoint.password);
    expect(second.body).not.toContain(endpoint.url.split("/v/")[1]!);
    expect(second.body).toContain(GONE_SENTENCE);
  });

  it("answers a used, expired or wrong address with the same friendly page", async () => {
    const { openBrowserViewer } = await import("./viewer-bridge.js");
    const endpoint = await openViewer();
    const { port } = new URL(endpoint.url);
    const token = endpoint.url.split("/v/")[1]!;
    const first = await get(endpoint.url);
    const used = await get(endpoint.url);
    const wrong = await get(`http://127.0.0.1:${port}/v/${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`);
    const empty = await get(`http://127.0.0.1:${port}/v/`);
    const short = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => { throw new Error("not used"); }, tokenTtlMs: 50 });
    let expired;
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      expired = await get(short.url);
    } finally {
      await short.close();
    }
    for (const reply of [used, wrong, empty, expired]) {
      expect(reply.status).toBe(404);
      expect(String(reply.headers["content-type"])).toMatch(/^text\/html/u);
      expect(reply.body).toContain(GONE_SENTENCE);
      expect(reply.body).not.toContain("<script");
      expect(reply.body).not.toContain("style=");
      expect(reply.body).not.toContain("<style");
      expect(reply.body).toContain('<link rel="stylesheet" href="/viewer.css">');
      expect(reply.body).toContain('data-state="gone"');
      expect(reply.body).toContain("<title>Omega desktop viewer</title>");
      expect(reply.body).toContain('<meta name="referrer" content="no-referrer">');
      expect(reply.body).not.toContain(endpoint.password);
      expect(reply.body).not.toContain(token);
      expect(reply.body).not.toContain(readPage(first.body).session);
      expect(reply.body).not.toMatch(/https?:\/\//u);
      for (const name of ["content-security-policy", "referrer-policy", "x-frame-options", "cache-control", "x-content-type-options", "cross-origin-resource-policy"]) {
        // Host and port differ between the two viewers only inside the policy's connect-src.
        const reference = String(first.headers[name]).replaceAll(/127\.0\.0\.1:\d+/gu, "H");
        expect(String(reply.headers[name]).replaceAll(/127\.0\.0\.1:\d+/gu, "H")).toBe(reference);
      }
    }
    expect(wrong.body).toBe(used.body);
    expect(empty.body).toBe(used.body);
    expect(expired.body).toBe(used.body);
    // A wrong Host is still the bare answer.
    const strange = await get(endpoint.url, { headers: { host: "evil.example" } });
    expect(strange.status).toBe(404);
    expect(strange.body).toBe("not found\n");
    expect(String(strange.headers["content-type"])).toMatch(/^text\/plain/u);
  });

  it("sends a Content-Security-Policy without unsafe-inline or unsafe-eval, Referrer-Policy: no-referrer and no caching on every answer", async () => {
    const endpoint = await openViewer();
    const port = new URL(endpoint.url).port;
    const answers = [await get(endpoint.url), await get(`http://127.0.0.1:${port}/app.js`), await get(`http://127.0.0.1:${port}/novnc/core/rfb.js`), await get(`http://127.0.0.1:${port}/nope`)];
    for (const answer of answers) {
      const policy = String(answer.headers["content-security-policy"]);
      expect(policy).toContain("default-src 'self'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain(`connect-src ws://127.0.0.1:${port}`);
      expect(policy).not.toContain("unsafe-inline");
      expect(policy).not.toContain("unsafe-eval");
      expect(policy).not.toMatch(/https?:\/\//u);
      expect(answer.headers["referrer-policy"]).toBe("no-referrer");
      expect(answer.headers["cache-control"]).toBe("no-store");
    }
    expect(answers[1]!.body).toContain("history.replaceState");
  });

  it("refuses the token from another origin, with a wrong Host, with a wrong token and by path tricks", async () => {
    const endpoint = await openViewer();
    const { port } = new URL(endpoint.url);
    const token = endpoint.url.split("/v/")[1]!;
    expect((await get(endpoint.url, { headers: { origin: "http://evil.example" } })).status).toBe(404);
    expect((await get(endpoint.url, { headers: { host: "evil.example" } })).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port}/v/${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port}/v/`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port}/novnc/../../package.json`)).status).toBe(404);
    expect((await get(`http://127.0.0.1:${port}/novnc/core/../../src/vnc-tunnel.ts`)).status).toBe(404);
    // Nothing above consumed it: the right origin still gets in, once.
    expect((await get(endpoint.url)).status).toBe(200);
    expect((await get(endpoint.url, { headers: { origin: `http://127.0.0.1:${port}` } })).status).toBe(404);
  });

  it("opens the WebSocket only for the page's own origin and its one-use session, and relays bytes both ways", async () => {
    const endpoint = await openViewer();
    const port = Number(new URL(endpoint.url).port);
    const origin = `http://127.0.0.1:${port}`;
    // Before the page was served there is no session: nothing opens.
    expect((await webSocket(port, { origin, protocol: "omega.guess" })).status).toBe(403);
    const { session } = readPage((await get(endpoint.url)).body);
    expect((await webSocket(port, { protocol: `omega.${session}` })).status).toBe(403);
    expect((await webSocket(port, { origin: "http://evil.example", protocol: `omega.${session}` })).status).toBe(403);
    expect((await webSocket(port, { origin: "http://127.0.0.1:1", protocol: `omega.${session}` })).status).toBe(403);
    expect((await webSocket(port, { origin })).status).toBe(403);
    expect((await webSocket(port, { origin, protocol: `omega.${session}`, path: "/other" })).status).toBe(403);
    const accepted = await webSocket(port, { origin, protocol: `omega.${session}` });
    expect(accepted.status).toBe(101);
    accepted.socket.write(maskedBinary(Buffer.from("RFB 003.008\n")));
    const echoed = await nextData(accepted.socket, accepted.rest);
    expect(echoed[0]).toBe(0x82);
    expect(echoed.subarray(2).toString("latin1")).toBe("RFB 003.008\n");
    accepted.socket.destroy();
    // The session was used: it opens nothing a second time.
    expect((await webSocket(port, { origin, protocol: `omega.${session}` })).status).toBe(403);
  });

  it("relays a frame that arrives in the same packet as the handshake", async () => {
    const endpoint = await openViewer();
    const port = Number(new URL(endpoint.url).port);
    const { session } = readPage((await get(endpoint.url)).body);
    const accepted = await webSocket(port, { origin: `http://127.0.0.1:${port}`, protocol: `omega.${session}`, sendWithHandshake: maskedBinary(Buffer.from("early")) });
    expect(accepted.status).toBe(101);
    const echoed = await nextData(accepted.socket, accepted.rest.length > 2 ? accepted.rest : Buffer.alloc(0));
    expect(echoed.subarray(2).toString("latin1")).toBe("early");
    accepted.socket.destroy();
  });

  it("ends one connection, and nothing else, when the tunnel cannot start", async () => {
    const endpoint = await openVncViewer({ ...desktop(), docker: join(toolDirectory, "missing-docker") });
    opened.push(endpoint);
    const port = Number(new URL(endpoint.url!).port);
    const { session } = readPage((await get(endpoint.url!)).body);
    const accepted = await webSocket(port, { origin: `http://127.0.0.1:${port}`, protocol: `omega.${session}` });
    expect(accepted.status).toBe(101);
    await new Promise<void>((resolve) => { accepted.socket.once("close", () => resolve()); accepted.socket.resume(); });
    expect((await get(`http://127.0.0.1:${port}/app.js`)).status).toBe(200);
  });

  it("forgets a session the page did not use, after its time to live", async () => {
    const { openBrowserViewer } = await import("./viewer-bridge.js");
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => { throw new Error("not used"); }, tokenTtlMs: 150 });
    try {
      const { session } = readPage((await get(viewer.url)).body);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` })).status).toBe(403);
    } finally {
      await viewer.close();
    }
  });

  it("closes with the endpoint: the port and the address stop answering and a connected viewer is dropped", async () => {
    const endpoint = await openViewer();
    const port = Number(new URL(endpoint.url).port);
    const { session } = readPage((await get(endpoint.url)).body);
    const live = await webSocket(port, { origin: `http://127.0.0.1:${port}`, protocol: `omega.${session}` });
    expect(live.status).toBe(101);
    const dropped = new Promise<void>((resolve) => live.socket.once("close", () => resolve()));
    await endpoint.close();
    await dropped;
    expect(await portIsOpen(port)).toBe(false);
    expect(await portIsOpen(endpoint.port)).toBe(false);
    await endpoint.close();
  });

  it("closes before its address was used: the unused token is refused", async () => {
    const endpoint = await openViewer();
    const port = Number(new URL(endpoint.url).port);
    await endpoint.close();
    await expect(get(endpoint.url)).rejects.toThrow();
    expect(await portIsOpen(port)).toBe(false);
  });

  it("lets the token expire after its time to live", async () => {
    const { openBrowserViewer } = await import("./viewer-bridge.js");
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => { throw new Error("not used"); }, tokenTtlMs: 50 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      const expired = await get(viewer.url);
      expect(expired.status).toBe(404);
      expect(expired.body).toContain(GONE_SENTENCE);
    } finally {
      await viewer.close();
    }
  });

  it("listens on 127.0.0.1 only", async () => {
    const endpoint = await openViewer();
    const port = Number(new URL(endpoint.url).port);
    expect((await get(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    const listening = (await import("node:child_process")).execFileSync("ss", ["-H", "-ltn", `sport = :${port}`], { encoding: "utf8" });
    expect(listening.trim().split("\n")).toHaveLength(1);
    expect(listening).toContain(`127.0.0.1:${port}`);
    expect(listening).not.toMatch(/(\*|0\.0\.0\.0|\[::\]):\d+/u);
  });
});

describe("the vendored noVNC", () => {
  const root = new URL("../vendor/novnc/", import.meta.url).pathname;
  const files = (directory: string): string[] => readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]));

  it("is version 1.6.0 and every file on disk has its sha256 pinned and matching", async () => {
    const { NOVNC_FILES, NOVNC_VERSION } = await import("./novnc-manifest.js");
    expect(NOVNC_VERSION).toBe("1.6.0");
    // README.md and VERSION.txt are this package's own notes about the vendored copy; every other file is upstream's, pinned.
    const onDisk = files("").filter((file) => file !== "VERSION.txt" && file !== "README.md").sort();
    expect(onDisk).toEqual(Object.keys(NOVNC_FILES).sort());
    for (const [file, hash] of Object.entries(NOVNC_FILES)) {
      expect(statSync(join(root, file)).isFile()).toBe(true);
      expect(createHash("sha256").update(readFileSync(join(root, file))).digest("hex")).toBe(hash);
    }
  });

  it("refuses to start when a vendored file differs from its pin", async () => {
    const { openBrowserViewer } = await import("./viewer-bridge.js");
    const copy = mkdtempSync(join(tmpdir(), "omega-novnc-copy-"));
    try {
      cpSync(root, copy, { recursive: true });
      appendFileSync(join(copy, "core/base64.js"), "\n// tampered\n");
      await expect(openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => { throw new Error("not used"); }, noVncRoot: `${copy}/` })).rejects.toThrow(/core\/base64\.js does not match its pinned sha256/u);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("the vendored noVNC's licensing", () => {
  const root = new URL("../vendor/novnc/", import.meta.url).pathname;

  it("has a README that names noVNC 1.6.0 (MPL-2.0) and pako (MIT) with their upstream addresses, beside their license files", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    for (const text of ["noVNC 1.6.0", "MPL-2.0", "https://github.com/novnc/noVNC", "pako", "MIT", "https://github.com/nodeca/pako"]) expect(readme).toContain(text);
    for (const file of ["LICENSE.txt", "AUTHORS", "vendor/pako/LICENSE"]) expect(statSync(join(root, file)).isFile()).toBe(true);
  });

  it("shows a visible Licenses link that serves THIRD-PARTY-NOTICES with noVNC's and pako's license texts", async () => {
    const endpoint = await openViewer();
    const page = await get(endpoint.url);
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/<footer id="notice">[\s\S]*<a href="\/THIRD-PARTY-NOTICES"[^>]*>Licenses<\/a>[\s\S]*<\/footer>/u);
    expect(page.body).toMatch(/<footer id="notice">[\s\S]*noVNC 1\.6\.0[\s\S]*MPL-2\.0[\s\S]*pako[\s\S]*MIT[\s\S]*<\/footer>/u);
    const base = endpoint.url.split("/v/")[0]!;
    const notices = await get(`${base}/THIRD-PARTY-NOTICES`);
    expect(notices.status).toBe(200);
    expect(String(notices.headers["content-type"])).toMatch(/^text\/plain/u);
    for (const text of ["noVNC 1.6.0", "MPL-2.0", "https://github.com/novnc/noVNC", "pako", "MIT", "https://github.com/nodeca/pako"]) expect(notices.body).toContain(text);
    expect(notices.body).toContain(readFileSync(join(root, "LICENSE.txt"), "utf8"));
    expect(notices.body).toContain(readFileSync(join(root, "vendor/pako/LICENSE"), "utf8"));
    for (const [path, file] of [["/novnc/LICENSE.txt", "LICENSE.txt"], ["/novnc/AUTHORS", "AUTHORS"], ["/novnc/vendor/pako/LICENSE", "vendor/pako/LICENSE"]] as const) {
      const reply = await get(`${base}${path}`);
      expect(reply.status).toBe(200);
      expect(String(reply.headers["content-type"])).toMatch(/^text\/plain/u);
      expect(reply.body).toBe(readFileSync(join(root, file), "utf8"));
    }
  });
});
