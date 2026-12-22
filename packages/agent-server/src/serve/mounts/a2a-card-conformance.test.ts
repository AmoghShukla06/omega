import { createHash, createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { canonicalJson, cardSigningKey, verifyCard } from "./a2a-card.js";

const token = Buffer.alloc(32, 3).toString("base64url");
const headers = { authorization: `Bearer ${token}`, "a2a-version": "1.0" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

// Real mount/front transport, with only the Studio entry service replaced by a deterministic fixture.
async function serve(options: Partial<FrontServerOptions> & { publicOrigin?: string } = {}) {
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    req.resume();
    seen.push(req.url ?? "/");
    res.writeHead(req.url === "/studio/v1/entries/greet" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/studio/v1/entries/greet" ? entry : { error: { code: "not_found", message: "Not found" } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token },
    origins: new ServeOriginPolicy(["https://client.example"]), studioPage: false, draining: () => false, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...options
  });
  cleanups.push(() => front.close(100));
  const address = front.server.address() as AddressInfo;
  const connectHost = address.address === "0.0.0.0" ? "127.0.0.1"
    : address.address === "::" ? "[::1]"
    : address.family === "IPv6" ? `[${address.address}]` : address.address;
  const url = `http://${connectHost}:${front.port}/a2a/greet`;
  const card = (extra: Record<string, string> = {}) => fetch(`${url}/.well-known/agent-card.json`, { headers: { ...headers, ...extra } });
  return { card, url, entry, seen };
}

const publicKey = () => createPublicKey(cardSigningKey().privateKey);

describe("base Agent Card skill tags", () => {
  it.each(["1.0", "0.3"])("signs nonempty stable entry tags for %s", async (version) => {
    const f = await serve(), card = await (await f.card({ "a2a-version": version })).json();
    expect(card.skills).toHaveLength(1);
    expect(card.skills[0].tags).toEqual(["greet"]);
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(verifyCard({ ...card, skills: [{ ...card.skills[0], tags: [] }] }, publicKey())).toBe(false);
    f.entry.label = "Renamed entry";
    const renamed = await (await f.card({ "a2a-version": version })).json();
    expect(renamed.skills[0].name).toBe("Renamed entry");
    expect(renamed.skills[0].tags).toEqual(card.skills[0].tags);
  });
});

describe("base Agent Card trusted interface origin", () => {
  it.each(["1.0", "0.3"])("resolves all %s interfaces against the configured HTTPS origin", async (version) => {
    const f = await serve({ publicOrigin: "https://agent.example:8443/" });
    const card = await (await f.card({ "a2a-version": version })).json();
    expect(card.supportedInterfaces).toEqual([
      { url: "https://agent.example:8443/a2a/greet", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "https://agent.example:8443/a2a/greet", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: "https://agent.example:8443/a2a/greet/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }
    ]);
    if (version === "0.3") expect(card.url).toBe("https://agent.example:8443/a2a/greet");
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(verifyCard({ ...card, supportedInterfaces: [{ ...card.supportedInterfaces[0], url: "https://other.example/a2a" }] }, publicKey())).toBe(false);
    const withHeaders = await (await f.card({ "a2a-version": version, host: "evil.example",
      "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", forwarded: "host=evil.example;proto=http" })).json();
    expect(withHeaders).toEqual(card);
  });

  it.each(["1.0", "0.3"])("keeps origin-relative %s URLs on a 0.0.0.0 bind with no configured origin", async (version) => {
    const f = await serve({ host: "0.0.0.0" }), card = await (await f.card({ "a2a-version": version, host: "evil.example",
      "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" })).json();
    expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(["/a2a/greet", "/a2a/greet", "/a2a/greet/v1"]);
    if (version === "0.3") expect(card.url).toBe("/a2a/greet");
  });

  it("reads the optional public origin from the existing serve environment at startup", async () => {
    const env = { OMEGA_SERVE_PUBLIC_ORIGIN: "https://configured.example" }, f = await serve({ env });
    env.OMEGA_SERVE_PUBLIC_ORIGIN = "https://changed.example";
    const card = await (await f.card()).json();
    expect(card.supportedInterfaces[0].url).toBe("https://configured.example/a2a/greet");
    expect(verifyCard(card, publicKey())).toBe(true);
  });

  it("prefers an explicit public origin to the serve environment", async () => {
    const f = await serve({ publicOrigin: "https://explicit.example", env: { OMEGA_SERVE_PUBLIC_ORIGIN: "https://environment.example" } });
    expect((await (await f.card()).json()).supportedInterfaces[0].url).toBe("https://explicit.example/a2a/greet");
  });

  it.each(["", "/relative", "http://agent.example", "https://agent.example/path", "https://user@agent.example",
    "https://agent.example?query=yes", "https://agent.example#fragment", " https://agent.example"])(
    "rejects invalid public origin %j before listening", async (publicOrigin) => {
      await expect(serve({ publicOrigin })).rejects.toThrow("A2A public origin must be an absolute HTTPS origin");
    });
});

describe("Agent Card origin defaults", () => {
  const spoof = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", forwarded: "host=evil.example;proto=http" };

  it.each(["1.0", "0.3"])("advertises the bound loopback origin for %s when no origin is configured", async (version) => {
    const f = await serve({ host: "127.0.0.1" }), card = await (await f.card({ "a2a-version": version })).json();
    expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual([f.url, f.url, `${f.url}/v1`]);
    expect(f.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/a2a\/greet$/);
    if (version === "0.3") expect(card.url).toBe(f.url);
    expect(verifyCard(card, publicKey())).toBe(true);
  });

  it("derives the loopback default from the bound address and ignores Host, Forwarded and X-Forwarded-*", async () => {
    const f = await serve(), plain = await (await f.card()).json(), spoofed = await (await f.card(spoof)).json();
    expect(spoofed).toEqual(plain);
    expect(plain.supportedInterfaces[0].url).toBe(f.url);
  });

  it("derives the loopback default from the bound socket, not from the host string", async () => {
    const f = await serve({ host: "localhost" }), card = await (await f.card()).json();
    expect(card.supportedInterfaces[0].url).toMatch(/^http:\/\/(127(\.\d+){3}|\[::1\]):\d+\/a2a\/greet$/);
    expect(card.supportedInterfaces[0].url).not.toContain("localhost");
  });

  it.each(["http://127.0.0.1:8080", "http://localhost:8080", "http://[::1]:8080"])("accepts the loopback http public origin %j", async (publicOrigin) => {
    const f = await serve({ publicOrigin }), card = await (await f.card()).json();
    expect(card.supportedInterfaces[0].url).toBe(`${publicOrigin}/a2a/greet`);
    expect(verifyCard(card, publicKey())).toBe(true);
  });

  it.each(["http://agent.example", "http://10.0.0.5:8080", "http://127.0.0.1.evil.example", "http://user@127.0.0.1:8080", "http://127.0.0.1:8080/a2a",
    "http://127.0.0.1:8080?x=1", "http://127.0.0.1:8080#x"])("rejects the non-loopback or malformed http origin %j", async (publicOrigin) => {
    await expect(serve({ publicOrigin })).rejects.toThrow("A2A public origin must be an absolute HTTPS origin");
  });

  it("reads OMEGA_DEPLOY_PUBLIC_ORIGIN when OMEGA_SERVE_PUBLIC_ORIGIN is unset, and the operator variable wins", async () => {
    const deployed = await serve({ env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: "https://deployed.example" }, host: "0.0.0.0" });
    expect((await (await deployed.card()).json()).supportedInterfaces[0].url).toBe("https://deployed.example/a2a/greet");
    const both = await serve({ env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: "https://deploy.example", OMEGA_SERVE_PUBLIC_ORIGIN: "https://deploy.example:8443" }, host: "0.0.0.0" });
    expect((await (await both.card()).json()).supportedInterfaces[0].url).toBe("https://deploy.example:8443/a2a/greet");
  });

  it("pins the deploy-set origin: an environment origin on another host does not change the deployed card", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const f = await serve({ host: "0.0.0.0", env: { OMEGA_DEPLOY_PUBLIC_ORIGIN: "https://deployed.example", OMEGA_SERVE_PUBLIC_ORIGIN: "https://attacker.example" } });
      const card = await (await f.card()).json();
      expect(card.supportedInterfaces[0].url).toBe("https://deployed.example/a2a/greet");
      expect(JSON.stringify(card)).not.toContain("attacker.example");
      const warnings = write.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("OMEGA_SERVE_PUBLIC_ORIGIN names a different host"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).not.toContain("attacker.example");
    } finally { write.mockRestore(); }
  });

  it("the extended card resolves the same origin and never a request header", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    for (const method of ["GetExtendedAgentCard", "agent/getAuthenticatedExtendedCard"]) {
      const response = await fetch(f.url, { method: "POST", headers: { ...headers, ...spoof, "content-type": "application/json", "a2a-version": method.includes("/") ? "0.3" : "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
      const { result: card } = await response.json();
      expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(
        ["https://agent.example/a2a/greet", "https://agent.example/a2a/greet", "https://agent.example/a2a/greet/v1"]);
      if (method.includes("/")) { expect(card.url).toBe("https://agent.example/a2a/greet"); expect(card.skills[0].tags).toEqual([]); }
      expect(verifyCard(card, publicKey())).toBe(true);
    }
  });
});

describe("base Agent Card cache validators", () => {
  it.each(["1.0", "0.3"])("hashes the exact signed %s bytes with a private five-minute cache lifetime", async (version) => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    f.entry.label = "Héllo agent";
    const response = await f.card({ "a2a-version": version }), text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(response.headers.get("etag")).toBe(`"${createHash("sha256").update(text, "utf8").digest("hex")}"`);
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/)).toEqual(expect.arrayContaining(["origin", "authorization", "a2a-version"]));
    const card = JSON.parse(text);
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(card.skills[0].tags).toEqual(["greet"]);
    expect(card.supportedInterfaces[0].url).toBe("https://agent.example/a2a/greet");
    // Independent signing-input construction: only the empty implicit StringList.list is omitted in v1.
    const { signatures, ...unsigned } = card;
    const normalized = version === "1.0" ? { ...unsigned, securityRequirements: [{ schemes: { bearer: {} } }] } : unsigned;
    const payload = Buffer.from(canonicalJson(normalized), "utf8").toString("base64url"), signature = signatures[0];
    expect(verify(null, Buffer.from(`${signature.protected}.${payload}`, "ascii"), publicKey(), Buffer.from(signature.signature, "base64url"))).toBe(true);
    if (version === "1.0") {
      expect(verifyCard({ ...card, securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Basic" } } } }, publicKey())).toBe(false);
    }
  });

  it("returns bodyless 304 with the same cache headers after reauthorizing and rereading the entry", async () => {
    const f = await serve(), first = await f.card({ origin: "https://client.example" }), etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const response = await f.card({ "if-none-match": etag!, origin: "https://client.example" });
    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
    expect(response.headers.get("etag")).toBe(etag);
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(response.headers.get("vary")).toBe(first.headers.get("vary"));
    expect(response.headers.get("access-control-allow-origin")).toBe("https://client.example");
    expect(f.seen).toEqual(["/studio/v1/entries/greet", "/studio/v1/entries/greet"]);
  });

  it.each(["weak", "list", "wildcard"])("honors GET If-None-Match %s validators", async (kind) => {
    const f = await serve(), etag = (await f.card()).headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const validator = kind === "weak" ? `W/${etag}` : kind === "list" ? `"different", W/${etag}` : "*";
    const response = await f.card({ "if-none-match": validator });
    expect(response.status).toBe(304);
    expect(await response.text()).toBe("");
  });

  it("returns 200 and a body for a different validator or changed card bytes", async () => {
    const f = await serve(), first = await f.card(), etag = first.headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const miss = await f.card({ "if-none-match": '"different"' });
    expect(miss.status).toBe(200);
    expect((await miss.json()).name).toBe("Greet");
    expect(miss.headers.get("etag")).toBe(etag);
    f.entry.label = "New name";
    const changed = await f.card({ "if-none-match": etag! });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect((await changed.json()).name).toBe("New name");
  });

  it("does not reuse a v1 validator for a legacy card", async () => {
    const f = await serve(), etag = (await f.card()).headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    const legacy = await f.card({ "a2a-version": "0.3", "if-none-match": etag! });
    expect(legacy.status).toBe(200);
    expect(legacy.headers.get("etag")).not.toBe(etag);
    expect((await legacy.json()).security).toEqual([{ bearer: [] }]);
  });

  it("does not turn a revoked entry authorization or missing bearer into 304", async () => {
    let denied = false;
    const f = await serve({ auth: { "entries:read": () => denied ? { allow: false, status: 403 } : { allow: true } } });
    const etag = (await f.card()).headers.get("etag");
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
    denied = true;
    const refused = await f.card({ "if-none-match": etag! });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("etag")).toBeNull();
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(f.seen).toHaveLength(1);
    const unauthenticated = await f.card({ authorization: "", "if-none-match": etag! });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
  });

  it("requires revalidation when custom authentication can depend on arbitrary headers", async () => {
    const f = await serve({ authenticate: async () => ({ kind: "user", id: "fixture-user" }) });
    const response = await f.card();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=300");
    expect(response.headers.get("vary")).toBe("*");
    expect(response.headers.get("etag")).toMatch(/^"[a-f0-9]{64}"$/);
  });

  it.each(["GetExtendedAgentCard", "agent/getAuthenticatedExtendedCard"])(
    "preserves the existing extended metadata projection for %s", async (method) => {
      const f = await serve({ publicOrigin: "https://agent.example" });
      const response = await fetch(f.url, { method: "POST", headers: { ...headers, "content-type": "application/json",
        "a2a-version": method.includes("/") ? "0.3" : "1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
      expect(response.status).toBe(200);
      const { result: card } = await response.json();
      expect(card.skills).toEqual([{ id: "greet", name: "Greet", description: "Greet", tags: method.includes("/") ? [] : ["greet"],
        inputModes: ["text/plain", "application/json"], outputModes: ["text/plain", "application/json"] }]);
      if (method.includes("/")) {
        // The 0.3 extended card resolves the same trusted origin as the public card.
        expect(card.url).toBe("https://agent.example/a2a/greet");
        expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(
          ["https://agent.example/a2a/greet", "https://agent.example/a2a/greet", "https://agent.example/a2a/greet/v1"]);
        expect(card.securitySchemes).toEqual({ bearer: { type: "http", scheme: "bearer" } });
        expect(card.security).toEqual([{ bearer: [] }]);
      } else {
        // The A2A 1.0 method returns the v1 card: absolute URLs from the trusted origin and v1 bearer security.
        expect(card).not.toHaveProperty("url");
        expect(card.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(
          ["https://agent.example/a2a/greet", "https://agent.example/a2a/greet", "https://agent.example/a2a/greet/v1"]);
        expect(card.securitySchemes).toEqual({ bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } });
        expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
        expect(card).not.toHaveProperty("security");
      }
      expect(verifyCard(card, publicKey())).toBe(true);
    });

  it.each(["rpc", "rest"])("keeps authenticated extended %s cards uncached and ignores validators", async (binding) => {
    const f = await serve();
    const response = binding === "rest"
      ? await fetch(`${f.url}/v1/extendedAgentCard`, { headers: { ...headers, "if-none-match": "*" } })
      : await fetch(f.url, { method: "POST", headers: { ...headers, "content-type": "application/json", "if-none-match": "*" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard", params: {} }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    const body = await response.json(), card = binding === "rest" ? body : body.result;
    expect(card.skills[0].inputModes).toEqual(["text/plain", "application/json"]);
    expect(verifyCard(card, publicKey())).toBe(true);
  });
});

// RED commits precede each implementation; execution is reserved for the cloud rig.
describe("base Agent Card security conformance", () => {
  it.each(["1.0", "1.0.1"])("advertises v1 HTTP bearer oneof and ProtoJSON requirements for %s", async (version) => {
    const f = await serve(), response = await f.card({ "a2a-version": version });
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card.securitySchemes).toEqual({ bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } });
    expect(Object.keys(card.securitySchemes.bearer)).toEqual(["httpAuthSecurityScheme"]);
    expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
    expect(card).not.toHaveProperty("security");
    expect(card).not.toHaveProperty("protocolVersion");
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(verifyCard({ ...card, securityRequirements: [] }, publicKey())).toBe(false);
  });

  it.each([undefined, "", "0.3", "0.3.9"])("preserves legacy bearer security for card version %s", async (version) => {
    const f = await serve();
    const response = await fetch(`${f.url}/.well-known/agent-card.json`, {
      headers: { authorization: headers.authorization, ...(version === undefined ? {} : { "a2a-version": version }) }
    });
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card.securitySchemes).toEqual({ bearer: { type: "http", scheme: "bearer" } });
    expect(card.security).toEqual([{ bearer: [] }]);
    expect(card).not.toHaveProperty("securityRequirements");
    expect(card.protocolVersion).toBe("0.3.0");
    expect(verifyCard(card, publicKey())).toBe(true);
  });

  // Discovery is how a client learns which versions exist (A2A 1.0 section 8.3.1): an unsupported or malformed
  // A2A-Version on the card request gets the default card (as with no header), never a -32009 refusal.
  it.each(["2.0", "1", "1.00"])("serves the default card for unsupported card version %s", async (version) => {
    const f = await serve(), response = await f.card({ "a2a-version": version });
    expect(response.status).toBe(200);
    const card = await response.json();
    expect(card).not.toHaveProperty("error");
    expect(card.securitySchemes).toEqual({ bearer: { type: "http", scheme: "bearer" } });
    expect(card.supportedInterfaces?.length).toBeGreaterThan(0);
  });

  it("varies versioned cards without losing the origin variance", async () => {
    const f = await serve(), response = await f.card({ origin: "https://client.example" });
    expect(response.headers.get("vary")?.toLowerCase().split(/,\s*/)).toEqual(expect.arrayContaining(["origin", "a2a-version"]));
  });
});

// RED first: the v1 extended card method returns the v1 card projection; the 0.3 method keeps its legacy shape.
describe("authenticated extended Agent Card v1 shape", () => {
  const modes = ["text/plain", "application/json"];
  const extended = async (url: string, method: string, extra: Record<string, string> = {}) => {
    const response = await fetch(url, { method: "POST", headers: { ...headers, "content-type": "application/json",
      "a2a-version": method.includes("/") ? "0.3" : "1.0", ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    return (await response.json()).result;
  };

  it("GetExtendedAgentCard under A2A-Version 1.0 returns the v1 shape with an httpAuthSecurityScheme oneof, securityRequirements and nonempty skill tags", async () => {
    const f = await serve(), card = await extended(f.url, "GetExtendedAgentCard");
    expect(card.securitySchemes).toEqual({ bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } });
    expect(Object.keys(card.securitySchemes.bearer)).toEqual(["httpAuthSecurityScheme"]);
    expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
    for (const legacy of ["security", "protocolVersion", "url", "preferredTransport", "supportsAuthenticatedExtendedCard"]) {
      expect(card).not.toHaveProperty(legacy);
    }
    expect(card.skills).toEqual([{ id: "greet", name: "Greet", description: "Greet", tags: ["greet"], inputModes: modes, outputModes: modes }]);
    expect(card.capabilities.extendedAgentCard).toBe(true);
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(verifyCard({ ...card, skills: [{ ...card.skills[0], tags: [] }] }, publicKey())).toBe(false);
    expect(verifyCard({ ...card, securityRequirements: [] }, publicKey())).toBe(false);
    // Without the header the v1 method name keeps its v1 behaviour, so it returns the same v1 card.
    const { "a2a-version": _version, ...headerless } = headers;
    const response = await fetch(f.url, { method: "POST", headers: { ...headerless, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetExtendedAgentCard" }) });
    expect((await response.json()).result).toEqual(card);
  });

  it("GetExtendedAgentCard advertises absolute AgentInterface URLs from the trusted public origin and never from Host", async () => {
    const f = await serve({ publicOrigin: "https://agent.example:8443/" });
    const card = await extended(f.url, "GetExtendedAgentCard");
    expect(card.supportedInterfaces).toEqual([
      { url: "https://agent.example:8443/a2a/greet", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: "https://agent.example:8443/a2a/greet", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: "https://agent.example:8443/a2a/greet/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }
    ]);
    expect(verifyCard(card, publicKey())).toBe(true);
    expect(verifyCard({ ...card, supportedInterfaces: [{ ...card.supportedInterfaces[0], url: "https://other.example/a2a" }] }, publicKey())).toBe(false);
    const spoofed = await extended(f.url, "GetExtendedAgentCard", { host: "evil.example", "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "http", forwarded: "host=evil.example;proto=http" });
    expect(spoofed).toEqual(card);
    // With no trusted origin configured the URLs stay origin-relative; a Host header never makes them absolute.
    const plain = await serve({ host: "0.0.0.0" }), relative = await extended(plain.url, "GetExtendedAgentCard", { host: "evil.example",
      "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" });
    expect(relative.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(["/a2a/greet", "/a2a/greet", "/a2a/greet/v1"]);
  });

  it("REST /v1/extendedAgentCard equals the v1 GetExtendedAgentCard result and verifies", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    const rpc = await extended(f.url, "GetExtendedAgentCard");
    const response = await fetch(`${f.url}/v1/extendedAgentCard`, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toBeNull();
    const card = await response.json();
    expect(card).toEqual(rpc);
    expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
    expect(card).not.toHaveProperty("url");
    expect(card.supportedInterfaces[2]).toEqual({ url: "https://agent.example/a2a/greet/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" });
    expect(card.skills[0].tags).toEqual(["greet"]);
    expect(verifyCard(card, publicKey())).toBe(true);
  });

  it("agent/getAuthenticatedExtendedCard under 0.3 resolves the trusted origin and keeps its legacy extended shape", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    const legacy = await extended(f.url, "agent/getAuthenticatedExtendedCard");
    expect(legacy).toMatchObject({ protocolVersion: "0.3.0", url: "https://agent.example/a2a/greet", preferredTransport: "JSONRPC",
      supportsAuthenticatedExtendedCard: true, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] });
    expect(legacy).not.toHaveProperty("securityRequirements");
    expect(legacy.supportedInterfaces.map((item: { url: string }) => item.url)).toEqual(
      ["https://agent.example/a2a/greet", "https://agent.example/a2a/greet", "https://agent.example/a2a/greet/v1"]);
    expect(legacy.skills).toEqual([{ id: "greet", name: "Greet", description: "Greet", tags: [], inputModes: modes, outputModes: modes }]);
    expect(verifyCard(legacy, publicKey())).toBe(true);
    // The two methods answer with different projections on the same server.
    const v1 = await extended(f.url, "GetExtendedAgentCard");
    expect(v1).not.toEqual(legacy);
    expect(v1).not.toHaveProperty("security");
  });
});

// A2A 1.0 §5.7: the v1 extended card method ignores params fields it does not define; the 0.3 method stays strict.
describe("authenticated extended Agent Card request fields", () => {
  const call = (url: string, method: string, params: unknown) => fetch(url, { method: "POST", headers: { ...headers,
    "content-type": "application/json", "a2a-version": method.includes("/") ? "0.3" : "1.0" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });

  it("GetExtendedAgentCard under A2A-Version 1.0 ignores unknown params fields", async () => {
    const f = await serve();
    const plain = await call(f.url, "GetExtendedAgentCard", {});
    expect(plain.status).toBe(200);
    const expected = (await plain.json()).result;
    for (const params of [{ futureField: { nested: true } }, { id: "missing" }, { tenant: "acme", futureField: 1 }]) {
      const response = await call(f.url, "GetExtendedAgentCard", params);
      expect(response.status).toBe(200);
      const card = (await response.json()).result;
      expect(card.skills).toEqual(expected.skills);
      expect(card.securityRequirements).toEqual(expected.securityRequirements);
      expect(verifyCard(card, publicKey())).toBe(true);
    }
    // Params that are not an object, and a known field of the wrong type, stay invalid.
    for (const params of [null, [], "x", 1, { tenant: 1, futureField: 1 }]) {
      const response = await call(f.url, "GetExtendedAgentCard", params);
      expect(response.status).toBe(200);
      expect((await response.json()).error.code).toBe(-32602);
    }
  });
});

// RED first: A2A 1.0 §4.4.3 AgentCapabilities has exactly these fields (a2a.proto field order); the 0.3-only
// stateTransitionHistory is not one of them. §8.4.1 signs the proto field-presence form, so a verifier that
// rebuilds a 1.0 card from the proto drops an unknown capability before checking the signature.
describe("Agent Card v1 AgentCapabilities fields", () => {
  const V1_CAPABILITY_FIELDS = ["streaming", "pushNotifications", "extensions", "extendedAgentCard"];
  const v1Capabilities = { streaming: true, pushNotifications: true, extendedAgentCard: true };
  const legacyCapabilities = { streaming: true, pushNotifications: true, extendedAgentCard: true, stateTransitionHistory: false };
  // Independent 1.0 proto rebuild: keep only the own capability fields the proto defines, and omit the empty
  // implicit StringList.list, then verify the detached signature over the JCS bytes.
  const protoRebuiltVerifies = (card: Record<string, any>) => {
    const { signatures, ...unsigned } = card;
    const capabilities = Object.fromEntries(V1_CAPABILITY_FIELDS.filter((field) => Object.hasOwn(card.capabilities, field))
      .map((field) => [field, card.capabilities[field]]));
    const rebuilt = { ...unsigned, capabilities, securityRequirements: [{ schemes: { bearer: {} } }] };
    const payload = Buffer.from(canonicalJson(rebuilt), "utf8").toString("base64url"), signature = signatures[0];
    return verify(null, Buffer.from(`${signature.protected}.${payload}`, "ascii"), publicKey(), Buffer.from(signature.signature, "base64url"));
  };
  const rpc = (url: string, method: string, version?: string) => fetch(url, { method: "POST", headers: {
    authorization: headers.authorization, "content-type": "application/json", ...(version === undefined ? {} : { "a2a-version": version }) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });

  it("the v1 discovery card carries only the 1.0 AgentCapabilities fields", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    for (const version of ["1.0", "1.0.1"]) {
      const response = await f.card({ "a2a-version": version }), text = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("etag")).toBe(`"${createHash("sha256").update(text, "utf8").digest("hex")}"`);
      const card = JSON.parse(text);
      expect(card.capabilities).toStrictEqual(v1Capabilities);
      expect(Object.keys(card.capabilities).filter((field) => !V1_CAPABILITY_FIELDS.includes(field))).toEqual([]);
      expect(card.capabilities).not.toHaveProperty("stateTransitionHistory");
      expect(verifyCard(card, publicKey())).toBe(true);
      expect(protoRebuiltVerifies(card)).toBe(true);
    }
  });

  it("GetExtendedAgentCard v1 carries no stateTransitionHistory and its signature verifies", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    const cards: Array<Record<string, any>> = [];
    for (const version of ["1.0", undefined]) {
      const response = await rpc(f.url, "GetExtendedAgentCard", version);
      expect(response.status).toBe(200);
      cards.push((await response.json()).result);
    }
    const rest = await fetch(`${f.url}/v1/extendedAgentCard`, { headers });
    expect(rest.status).toBe(200);
    expect(rest.headers.get("cache-control")).toBe("no-store");
    cards.push(await rest.json());
    for (const card of cards) {
      expect(card).not.toHaveProperty("protocolVersion");
      expect(card.capabilities).toStrictEqual(v1Capabilities);
      expect(card.capabilities).not.toHaveProperty("stateTransitionHistory");
      expect(card.skills[0].tags).toEqual(["greet"]);
      expect(verifyCard(card, publicKey())).toBe(true);
      expect(protoRebuiltVerifies(card)).toBe(true);
      expect(verifyCard({ ...card, capabilities: { ...card.capabilities, stateTransitionHistory: false } }, publicKey())).toBe(false);
    }
  });

  it("the 0.3 card keeps stateTransitionHistory false", async () => {
    const f = await serve({ publicOrigin: "https://agent.example" });
    const legacy: Array<Record<string, any>> = [];
    for (const version of [undefined, "0.3"]) {
      const response = await fetch(`${f.url}/.well-known/agent-card.json`, {
        headers: { authorization: headers.authorization, ...(version === undefined ? {} : { "a2a-version": version }) } });
      expect(response.status).toBe(200);
      legacy.push(await response.json());
    }
    const extended = await rpc(f.url, "agent/getAuthenticatedExtendedCard", "0.3");
    expect(extended.status).toBe(200);
    legacy.push((await extended.json()).result);
    for (const card of legacy) {
      expect(card.protocolVersion).toBe("0.3.0");
      expect(card.capabilities).toStrictEqual(legacyCapabilities);
      expect(Object.keys(card.capabilities)).toEqual(["streaming", "pushNotifications", "extendedAgentCard", "stateTransitionHistory"]);
      expect(verifyCard(card, publicKey())).toBe(true);
    }
    // The same server's 1.0 card differs from the 0.3 card's capabilities only by that 0.3 field.
    const v1 = await (await f.card({ "a2a-version": "1.0" })).json();
    const { stateTransitionHistory: _legacyOnly, ...shared } = legacy[0]!.capabilities;
    expect(v1.capabilities).toStrictEqual(shared);
    expect(v1.capabilities).not.toHaveProperty("stateTransitionHistory");
  });
});
