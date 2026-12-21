import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTeamsAdapter, createTeamsTokenVerifier, decodeTeamsActivity, isTeamsServiceUrlAllowed } from "./teams.js";

const NOW = 1_700_000_000_000, APP = "fixture-app", ISSUER = "https://api.botframework.com";
const METADATA = "https://login.botframework.com/v1/.well-known/openidconfiguration";
const JWKS = "https://login.botframework.com/v1/.well-known/keys";
const SERVICE = "https://smba.trafficmanager.net/teams/";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
function bearer(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = pair.privateKey) {
  const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "fixture-key", typ: "JWT", ...header })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ iss: ISSUER, aud: APP, exp: NOW / 1000 + 3600, nbf: NOW / 1000 - 10, ...claims })).toString("base64url");
  return `Bearer ${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url")}`;
}
function verificationFixture() {
  let now = NOW;
  const calls: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    calls.push(String(url));
    expect(init?.redirect).toBe("error");
    if (String(url) === METADATA) return Response.json({ jwks_uri: JWKS });
    if (String(url) === JWKS) return Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "fixture-key", use: "sig", alg: "RS256" }] });
    throw new Error("Unexpected fixture request");
  };
  return { calls, verify: createTeamsTokenVerifier({ appId: APP, fetch: transport, now: () => now }), advance: (ms: number) => { now += ms; } };
}
function activity(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "message", id: "activity-1", channelId: "msteams", serviceUrl: SERVICE,
    conversation: { id: "conversation-1", conversationType: "channel" }, replyToId: "root-1",
    from: { id: "teams-user", aadObjectId: "aad-user" }, recipient: { id: `28:${APP}` },
    text: "<at>bot</at> Hello, Ada", channelData: { tenant: { id: "tenant-1" } }, ...extra });
}

describe("Teams Bot Framework JWT verification", () => {
  it("accepts a valid RS256 bearer and caches metadata and JWKS", async () => {
    const f = verificationFixture();
    expect(await f.verify(bearer())).toBe(true);
    expect(await f.verify(bearer())).toBe(true);
    expect(f.calls).toEqual([METADATA, JWKS]);
    f.advance(3_600_001);
    expect(await f.verify(bearer({ exp: NOW / 1000 + 7200 }))).toBe(true);
    expect(f.calls).toEqual([METADATA, JWKS, METADATA, JWKS]);
  });

  it("refuses wrong issuer audience expired future missing times unknown kid algorithm and bad signature before decode", async () => {
    const f = verificationFixture();
    const invalid = [undefined, "Bearer malformed", bearer({ iss: "https://wrong.invalid" }), bearer({ aud: "other-app" }),
      bearer({ exp: NOW / 1000 - 301 }), bearer({ nbf: NOW / 1000 + 301 }), bearer({ exp: null }), bearer({ nbf: null }),
      bearer({}, { kid: "unknown" }), bearer({}, { alg: "HS256" }), bearer({}, {}, other.privateKey)];
    const decoded: unknown[] = [];
    for (const authorization of invalid) if (await f.verify(authorization)) decoded.push(decodeTeamsActivity(activity(), APP));
    expect(decoded).toEqual([]);
    for (const authorization of invalid) expect(await f.verify(authorization)).toBe(false);
  });

  it("permits at most five minutes of clock skew", async () => {
    const f = verificationFixture();
    expect(await f.verify(bearer({ exp: NOW / 1000 - 299, nbf: NOW / 1000 - 600 }))).toBe(true);
    expect(await f.verify(bearer({ nbf: NOW / 1000 + 300 }))).toBe(true);
    expect(await f.verify(bearer({ exp: NOW / 1000 - 300 }))).toBe(false);
  });

  it("fails closed on metadata failures and refuses untrusted JWKS URLs", async () => {
    for (const response of [Response.json({}, { status: 503 }), Response.json({ jwks_uri: "http://login.botframework.com/keys" }),
      Response.json({ jwks_uri: "https://other.invalid/keys" })]) {
      const calls: string[] = [];
      const verify = createTeamsTokenVerifier({ appId: APP, now: () => NOW, fetch: async url => { calls.push(String(url)); return response; } });
      expect(await verify(bearer())).toBe(false);
      expect(calls).toEqual([METADATA]);
    }
  });
});

describe("decodeTeamsActivity", () => {
  it("maps conversation root and AAD sender and strips mention markup", () => {
    expect(decodeTeamsActivity(activity(), APP)).toEqual({ source: { platform: "teams", chatId: "conversation-1", threadId: "root-1",
      userId: "aad-user", chatType: "channel" }, text: "Hello, Ada", messageId: "activity-1", replyToMessageId: "root-1" });
    const root = decodeTeamsActivity(activity({ replyToId: undefined, from: { id: "teams-user" }, conversation: { id: "dm-1", conversationType: "personal" } }), APP);
    expect(root).toMatchObject({ source: { chatId: "dm-1", threadId: "dm-1", userId: "teams-user", chatType: "dm" }, replyToMessageId: "activity-1" });
  });

  it("drops activities from non-Teams channels even when they carry allowed tenant and user fields", () => {
    for (const channelId of ["directline", "webchat", undefined]) expect(decodeTeamsActivity(activity({ channelId }), APP)).toBeUndefined();
  });

  it("a channel root starts its own thread and replies to it join that root", () => {
    const root = decodeTeamsActivity(activity({ id: "root-1", replyToId: undefined }), APP);
    const reply = decodeTeamsActivity(activity({ id: "reply-1", replyToId: "root-1" }), APP);
    const other = decodeTeamsActivity(activity({ id: "root-2", replyToId: undefined }), APP);
    expect(root?.source.threadId).toBe("root-1"); expect(reply?.source.threadId).toBe("root-1"); expect(other?.source.threadId).toBe("root-2");
  });

  it("drops non-message own bot empty and malformed activities", () => {
    for (const raw of [activity({ type: "typing" }), activity({ from: { id: `28:${APP}` } }), activity({ from: { id: APP } }),
      activity({ from: { id: "other-bot", role: "bot" } }), activity({ from: { id: "recipient" }, recipient: { id: "recipient" } }),
      activity({ text: "<at>bot</at>" }), activity({ conversation: {} }), "null", "{broken"]) {
      expect(decodeTeamsActivity(raw, APP)).toBeUndefined();
    }
  });
});

function deliveryFixture(tenantId?: string) {
  const calls: Array<{ url: string; init?: RequestInit }> = [], password = randomBytes(32).toString("hex"), held: string[] = [];
  let now = NOW, tokens = 0, failure = false;
  const transport: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
    expect(init?.redirect).toBe("error");
    if (String(url).includes("/oauth2/v2.0/token")) {
      tokens++;
      return failure ? Response.json({ error: password }, { status: 401 })
        : Response.json({ access_token: `fixture-access-${tokens}`, expires_in: 3600, token_type: "Bearer" });
    }
    return failure ? Response.json({ error: password }, { status: 400 }) : Response.json({ id: "reply-1" });
  };
  const adapter = createTeamsAdapter({ appId: APP, appPassword: password, serviceUrl: SERVICE, fetch: transport, now: () => now,
    onAccessToken: token => { held.push(token); }, ...(tenantId === undefined ? {} : { tenantId }) });
  return { calls, adapter, password, held, advance: (ms: number) => { now += ms; }, fail: () => { failure = true; } };
}

describe("Teams approval cards", () => {
  const card = { type: "AdaptiveCard", version: "1.2", body: [{ type: "TextBlock", text: "Review change" }],
    actions: [{ type: "Action.Submit", title: "Approve", data: { action: "omega_approve", token: "fixture-opaque-value" } }] };

  it("sends an authenticated Adaptive Card reply and returns its activity id", async () => {
    const f = deliveryFixture("tenant-1");
    expect(await f.adapter.sendCard("conversation/1", card, "root/1")).toEqual({ success: true, messageId: "reply-1" });
    expect(f.calls[1]).toMatchObject({ url: `${SERVICE}v3/conversations/conversation%2F1/activities/root%2F1`, init: { method: "POST" } });
    expect(new Headers(f.calls[1]?.init?.headers).get("authorization")).toBe("Bearer fixture-access-1");
    expect(JSON.parse(String(f.calls[1]?.init?.body))).toEqual({ type: "message", replyToId: "root/1",
      attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }] });
  });

  it("updates the original activity with PUT and reuses the held connector token", async () => {
    const f = deliveryFixture(); await f.adapter.sendCard("conversation/1", card, "root/1");
    const decided = { ...card, actions: [], body: [{ type: "TextBlock", text: "Approved by reviewer" }] };
    expect(await f.adapter.updateCard("conversation/1", "reply/1", decided)).toEqual({ success: true, messageId: "reply/1" });
    expect(f.calls.filter(call => call.url.includes("/token"))).toHaveLength(1);
    expect(f.calls[2]).toMatchObject({ url: `${SERVICE}v3/conversations/conversation%2F1/activities/reply%2F1`, init: { method: "PUT" } });
    expect(new Headers(f.calls[2]?.init?.headers).get("authorization")).toBe("Bearer fixture-access-1");
    expect(JSON.parse(String(f.calls[2]?.init?.body))).toEqual({ type: "message", id: "reply/1",
      attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: decided }] });
  });

  it("card transport failures are sanitized and missing activity identities never fetch", async () => {
    const f = deliveryFixture();
    expect((await f.adapter.sendCard("", card, "root")).success).toBe(false);
    expect((await f.adapter.sendCard("conversation", card, "")).success).toBe(false);
    expect((await f.adapter.updateCard("conversation", "", card)).success).toBe(false);
    expect(f.calls).toEqual([]);
    f.fail();
    expect(await f.adapter.sendCard("conversation", card, "root")).toEqual({ success: false, error: "Teams delivery failed", retryable: false });
    expect(await f.adapter.updateCard("conversation", "reply", card)).toEqual({ success: false, error: "Teams delivery failed", retryable: false });
  });
});

describe("Teams replies", () => {
  it("posts an authenticated reply to the conversation and replyToId under the service URL path", async () => {
    const f = deliveryFixture("tenant-1");
    expect(await f.adapter.send("conversation/1", "Hello", "root/1")).toEqual({ success: true, messageId: "reply-1" });
    expect(f.calls[0]?.url).toBe("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
    expect(Object.fromEntries(new URLSearchParams(String(f.calls[0]?.init?.body)))).toEqual({
      grant_type: "client_credentials", client_id: APP, client_secret: f.password, scope: "https://api.botframework.com/.default" });
    expect(f.held).toEqual(["fixture-access-1"]);
    expect(f.calls[1]).toMatchObject({ url: `${SERVICE}v3/conversations/conversation%2F1/activities/root%2F1`, init: { method: "POST" } });
    expect(new Headers(f.calls[1]?.init?.headers).get("authorization")).toBe("Bearer fixture-access-1");
    expect(JSON.parse(String(f.calls[1]?.init?.body))).toEqual({ type: "message", text: "Hello", replyToId: "root/1" });
  });

  it("caches the client credentials token until expiry and coalesces concurrent token requests", async () => {
    const f = deliveryFixture();
    await Promise.all([f.adapter.send("c", "one", "r"), f.adapter.send("c", "two", "r")]);
    f.advance(3_599_000); await f.adapter.send("c", "three", "r");
    expect(f.calls.filter(call => call.url.includes("/token"))).toHaveLength(1);
    expect(f.calls[0]?.url).toBe("https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token");
    f.advance(1_000); await f.adapter.send("c", "four", "r");
    expect(f.calls.filter(call => call.url.includes("/token"))).toHaveLength(2);
    expect(new Headers(f.calls.at(-1)?.init?.headers).get("authorization")).toBe("Bearer fixture-access-2");
  });

  it("refuses HTTP unlisted hosts suffix tricks credentials queries and nonstandard ports before fetching", () => {
    const calls: string[] = [];
    const transport: typeof fetch = async url => { calls.push(String(url)); throw new Error("Must not fetch"); };
    for (const serviceUrl of ["http://smba.trafficmanager.net/", "https://other.invalid/", "https://evilbotframework.com/", "https://smba.trafficmanager.net.evil.invalid/",
      "https://user:password@smba.trafficmanager.net/", "https://smba.trafficmanager.net:8443/", "https://smba.trafficmanager.net/?q=x", "https://smba.trafficmanager.net/#fragment"]) {
      expect(isTeamsServiceUrlAllowed(serviceUrl)).toBe(false);
      expect(() => createTeamsAdapter({ appId: APP, appPassword: "fixture-password", serviceUrl, fetch: transport })).toThrow("Invalid Teams service URL");
    }
    expect(calls).toEqual([]);
    expect(isTeamsServiceUrlAllowed("https://connector.botframework.com/")).toBe(true);
    expect(isTeamsServiceUrlAllowed("https://connector.example/", ["connector.example"])).toBe(true);
    expect(isTeamsServiceUrlAllowed(SERVICE, [])).toBe(false);
  });

  it("never matches a wildcard host rule with fewer than two labels after the star (*.com, *., *)", () => {
    for (const rule of ["*.com", "*.", "*", "*.COM", "*.localhost"]) {
      for (const serviceUrl of ["https://evil.com/", "https://smba.trafficmanager.net/", "https://a.b.example.com/", "https://x.localhost/", "https://com/"]) {
        expect(isTeamsServiceUrlAllowed(serviceUrl, [rule]), `${rule} ${serviceUrl}`).toBe(false);
      }
    }
    expect(isTeamsServiceUrlAllowed("https://connector.botframework.com/", ["*.botframework.com"])).toBe(true);
    expect(isTeamsServiceUrlAllowed("https://botframework.com/", ["*.botframework.com"])).toBe(false);
    expect(isTeamsServiceUrlAllowed("https://evil.com/", ["*.com", "*.botframework.com"])).toBe(false);
    expect(isTeamsServiceUrlAllowed("https://connector.botframework.com/", ["*.com", "*.botframework.com"])).toBe(true);
    expect(isTeamsServiceUrlAllowed("https://smba.trafficmanager.net/")).toBe(true); // default hosts unchanged
  });

  it("does not echo credential-bearing transport or API failures", async () => {
    const f = deliveryFixture(); f.fail();
    expect(await f.adapter.send("c", "text", "r")).toEqual({ success: false, error: "Teams delivery failed", retryable: false });
    const g = deliveryFixture(); await g.adapter.send("c", "first", "r"); g.fail();
    expect(JSON.stringify(await g.adapter.send("c", "second", "r"))).not.toContain(g.password);
    const h = createTeamsAdapter({ appId: APP, appPassword: f.password, serviceUrl: SERVICE,
      fetch: async () => { throw new Error(f.password); } });
    expect(JSON.stringify(await h.send("c", "text", "r"))).not.toContain(f.password);
  });
});

describe("polish", () => {
  const S5 = "The live dashboard chart is here:\n\n[visits.png](https://dashboards.example.test/lakeside/visits.png)";
  const S9 = "Building the weekly ops report and the queue chart now.\n\nStopped: I couldn't finish this, so nothing was attached. Send your message again the same way to retry. If it fails again, try rewording it.";
  it("polish: send and edit deliver a markdown link and a labelled closing unchanged, with no textFormat", async () => {
    const f = deliveryFixture("tenant-1");
    await f.adapter.send("conversation-1", S5, "root-1");
    await f.adapter.edit!("conversation-1", "reply-1", S9);
    const bodies = f.calls.filter(call => !call.url.includes("/oauth2/")).map(call => JSON.parse(String(call.init?.body)) as Record<string, unknown>);
    expect(bodies).toEqual([{ type: "message", text: S5, replyToId: "root-1" }, { type: "message", id: "reply-1", text: S9 }]);
    for (const body of bodies) expect(body).not.toHaveProperty("textFormat");
  });
});
