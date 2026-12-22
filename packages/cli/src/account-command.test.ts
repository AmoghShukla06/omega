import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { accountCommand } from "./account-command.js";
import { OmegaAccountStore } from "./account/session-store.js";
import { RedactedSecret } from "./connect/redacted-secret.js";

const SESSION_TOKEN = "omega_sess_super-secret-value-do-not-print";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function tempStore(): OmegaAccountStore {
  const root = mkdtempSync(path.join(tmpdir(), "omega-account-cmd-"));
  roots.push(root);
  return new OmegaAccountStore({ dir: root });
}

function collector(): { readonly stream: NodeJS.WritableStream; text(): string } {
  const chunks: string[] = [];
  return {
    stream: { write: (chunk: string) => (chunks.push(chunk), true) } as unknown as NodeJS.WritableStream,
    text: () => chunks.join("")
  };
}

const ATTACHMENT = {
  schemaVersion: "omega-cli-session/v1",
  account: { id: "acct-alice", email: "alice@example.test" },
  org: { id: "org-team", name: "Alice team", role: "owner", personal: false, seats: 3 },
  billingAccountId: "org-personal",
  memory: { id: "org:org-team", kind: "org", tenantId: "acct-alice", orgId: "org-team", readable: true },
  rateCardVersion: "test-card.v1",
  models: [
    {
      modelId: "house-flash",
      access: "omega_served",
      orgDefault: true,
      rate: { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6, provisional: true, source: "fixture" }
    },
    { modelId: "gpt-unpriced", access: "denied", reason: "no_published_rate" }
  ],
  plan: {
    planId: "free",
    displayName: "Free",
    chatMessagesPerDay: 20,
    monthlyConsoleAllowanceUsdCents: 0,
    modelClasses: ["basic"],
    provisional: true
  },
  notices: ["byo_not_wired", "org_scope_split", "provisional_rates"]
};

/** A fetch that answers the login + attach exchange and records exactly what the client sent. */
function fakeServer(overrides: Partial<Record<string, { status: number; body: unknown }>> = {}) {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])
    );
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {})
    });
    for (const [fragment, response] of Object.entries(overrides)) {
      if (url.includes(fragment) && response !== undefined) {
        return new Response(JSON.stringify(response.body), {
          status: response.status,
          headers: { "content-type": "application/json" }
        });
      }
    }
    if (url.endsWith("/auth/start")) {
      return new Response(JSON.stringify({ exists: true, next: "otp" }), { status: 200 });
    }
    if (url.endsWith("/auth/email/verify")) {
      return new Response(
        JSON.stringify({ account: { id: "acct-alice", email: "alice@example.test" }, session: { token: SESSION_TOKEN } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (url.endsWith("/auth/cli/session")) {
      return new Response(JSON.stringify(ATTACHMENT), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: { message: "unexpected route" } }), { status: 404 });
  };
  return { impl, seen };
}

describe("omega account login", () => {
  it("signs in with a one-time code, attaches, and stores the session 0600", async () => {
    const out = collector();
    const store = tempStore();
    const server = fakeServer();

    const code = await accountCommand(
      ["login", "--server", "http://omega.test", "--email", "alice@example.test", "--code", "123456"],
      { stdout: out.stream, store, fetch: server.impl }
    );

    expect(code).toBe(0);
    const stored = await store.load();
    expect(stored?.accountId).toBe("acct-alice");
    expect(stored?.serverUrl).toBe("http://omega.test");
    expect(stored?.token.reveal()).toBe(SESSION_TOKEN);
    expect((statSync(store.file).mode & 0o777).toString(8)).toBe("600");
  });

  it("never writes or prints the token in any recoverable form", async () => {
    const out = collector();
    const store = tempStore();
    const server = fakeServer();

    await accountCommand(["login", "--server", "http://omega.test", "--email", "alice@example.test", "--code", "1"], {
      stdout: out.stream,
      store,
      fetch: server.impl
    });

    // Not in stdout.
    expect(out.text()).not.toContain(SESSION_TOKEN);
    // The one place it legitimately appears is the on-disk credential and the Authorization header.
    const attach = server.seen.find((request) => request.url.endsWith("/auth/cli/session"));
    expect(attach?.headers.authorization).toBe(`Bearer ${SESSION_TOKEN}`);
    // And it is redacted in memory: any accidental stringification yields a preview, not the value.
    const stored = await store.load();
    expect(String(stored!.token)).not.toContain(SESSION_TOKEN);
    expect(JSON.stringify(stored)).not.toContain(SESSION_TOKEN);
  });

  it("sends the Bearer and nothing else — no org, scope, or account id from the client", async () => {
    const store = tempStore();
    const server = fakeServer();

    await accountCommand(["login", "--server", "http://omega.test", "--email", "alice@example.test", "--code", "1"], {
      stdout: collector().stream,
      store,
      fetch: server.impl
    });

    const attach = server.seen.find((request) => request.url.endsWith("/auth/cli/session"));
    expect(attach).toBeDefined();
    expect(Object.keys(attach!.headers)).toEqual(["authorization"]);
    expect(attach!.url).toBe("http://omega.test/auth/cli/session");
    expect(attach!.url).not.toContain("orgId");
    expect(attach!.body).toBeUndefined();
  });

  it("does not store a credential it could not attach with", async () => {
    const err = collector();
    const store = tempStore();
    const server = fakeServer({
      "/auth/cli/session": { status: 401, body: { error: { message: "gone" } } }
    });

    const code = await accountCommand(
      ["login", "--server", "http://omega.test", "--email", "alice@example.test", "--code", "1"],
      { stdout: collector().stream, stderr: err.stream, store, fetch: server.impl }
    );

    expect(code).toBe(1);
    expect(await store.load()).toBeUndefined();
    expect(err.text()).toContain("omega account login");
  });

  it("prints the attachment, including the org, the memory layer and the honest gaps", async () => {
    const out = collector();
    const server = fakeServer();

    await accountCommand(["login", "--server", "http://omega.test", "--email", "alice@example.test", "--code", "1"], {
      stdout: out.stream,
      store: tempStore(),
      fetch: server.impl
    });

    const text = out.text();
    expect(text).toContain("alice@example.test");
    expect(text).toContain("Alice team");
    expect(text).toContain("org:org-team");
    expect(text).toContain("org-personal");
    // The split between the memory org and the billing org is rendered in words, not left implicit.
    expect(text).toContain("DIFFERENT orgs");
    expect(text).toContain("Bring-your-own provider keys are not wired");
  });

  it("hedges the code-request message rather than claiming an email was sent", async () => {
    const out = collector();
    const err = collector();
    const server = fakeServer();

    const code = await accountCommand(["login", "--server", "http://omega.test", "--email", "nobody@example.test"], {
      stdout: out.stream,
      stderr: err.stream,
      store: tempStore(),
      fetch: server.impl
    });

    // No prompt available and no --code: it tells the user how to finish rather than guessing.
    expect(code).toBe(2);
    expect(out.text()).toContain("If nobody@example.test can sign in");
    expect(out.text()).not.toContain("We sent");
  });
});

describe("omega account status / whoami / models", () => {
  async function signedInStore(): Promise<OmegaAccountStore> {
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "http://omega.test",
      token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
      accountId: "acct-alice",
      email: "alice@example.test",
      loggedInAt: "2026-07-27T00:00:00.000Z",
      orgIdHint: "org-stale",
      orgNameHint: "Stale name"
    });
    return store;
  }

  it("re-reads the org from the server rather than trusting the stored hint", async () => {
    const out = collector();
    const server = fakeServer();

    const code = await accountCommand(["status"], { stdout: out.stream, store: await signedInStore(), fetch: server.impl });

    expect(code).toBe(0);
    // The stored hint says "Stale name"; the server says "Alice team". The server wins.
    expect(out.text()).toContain("Alice team");
    expect(out.text()).not.toContain("Stale name");
    expect(server.seen.some((request) => request.url.endsWith("/auth/cli/session"))).toBe(true);
  });

  it("reports a revoked session as signed out instead of showing the last known scope", async () => {
    const err = collector();
    const server = fakeServer({ "/auth/cli/session": { status: 401, body: {} } });

    const code = await accountCommand(["status"], {
      stdout: collector().stream,
      stderr: err.stream,
      store: await signedInStore(),
      fetch: server.impl
    });

    expect(code).toBe(1);
    expect(err.text()).toContain("no longer valid");
    // Critically, it did NOT fall back to printing the cached org.
    expect(err.text()).not.toContain("Stale name");
  });

  it("prints one line for whoami", async () => {
    const out = collector();
    const code = await accountCommand(["whoami"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeServer().impl
    });

    expect(code).toBe(0);
    expect(out.text().trim().split("\n")).toHaveLength(1);
    expect(out.text()).toContain("alice@example.test");
  });

  it("lists the roster with rates, marks the org default, and explains an unbillable model", async () => {
    const out = collector();

    const code = await accountCommand(["models"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeServer().impl
    });

    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("house-flash");
    expect(text).toContain("$0.15/1M in");
    expect(text).toContain("[provisional rate]");
    expect(text).toMatch(/\*\s+house-flash/);
    // A model the org configured but we cannot price is shown as unavailable WITH the reason, never
    // silently priced at the house rate.
    expect(text).toContain("gpt-unpriced");
    expect(text).toContain("no published rate, so it cannot be billed");
  });

  it("says it is not signed in rather than failing obscurely", async () => {
    const out = collector();
    expect(await accountCommand(["status"], { stdout: out.stream, store: tempStore(), fetch: fakeServer().impl })).toBe(1);
    expect(out.text()).toContain("omega account login");
  });
});

function governanceServer(options: { readonly denyMutations?: boolean } = {}) {
  const seen: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])
    );
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    seen.push({ url, method, headers, ...(body === undefined ? {} : { body }) });

    if (url.endsWith("/auth/cli/session")) {
      return new Response(JSON.stringify(ATTACHMENT), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/auth/orgs/org-team/invites")) {
      if (options.denyMutations) {
        return new Response(JSON.stringify({ error: { message: "Only an owner or admin may manage members." } }), {
          status: 403,
          headers: { "content-type": "application/json" }
        });
      }
      if (method === "POST") {
        if ((body as { manualDelivery?: unknown } | undefined)?.manualDelivery !== true) {
          return new Response(JSON.stringify({ error: { code: "ACC_INVITE_DELIVERY_REQUIRED", message: "Invite delivery is unavailable in this Alpha build. Set manualDelivery to true to receive a one-time token." } }), {
            status: 400,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ token: "one-time-invite-secret", invite: { id: "inv-bob", email: (body as { email: string }).email, role: (body as { role: string }).role, status: "pending" } }), {
          status: 201,
          headers: { "content-type": "application/json" }
        });
      }
    }
    if (url.endsWith("/auth/orgs/org-team/members")) {
      if (options.denyMutations && method !== "GET") {
        return new Response(JSON.stringify({ error: { message: "Only an owner or admin may manage members." } }), {
          status: 403,
          headers: { "content-type": "application/json" }
        });
      }
      if (method === "GET") {
        return new Response(JSON.stringify({ members: [{ orgId: "org-team", accountId: "acct-bob", role: "member", createdAt: "2026-07-27T00:00:00.000Z" }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    }
    if (url.endsWith("/auth/orgs/org-team/members/acct-bob")) {
      if (options.denyMutations) {
        return new Response(JSON.stringify({ error: { message: "Only an owner or admin may manage members." } }), {
          status: 403,
          headers: { "content-type": "application/json" }
        });
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ orgId: "org-team", accountId: "acct-bob", role: (body as { role: string }).role }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, removed: { orgId: "org-team", accountId: "acct-bob" } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    }
    return new Response(JSON.stringify({ error: { message: `unexpected ${method} ${url}` } }), {
      status: 404,
      headers: { "content-type": "application/json" }
    });
  };
  return { impl, seen };
}

describe("omega account org members", () => {
  it("lists, invites, changes roles, and removes through the live governance routes", async () => {
    const server = governanceServer();
    const store = await (async () => {
      const value = tempStore();
      await value.save({
        version: 1,
        serverUrl: "http://omega.test",
        token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
        accountId: "acct-alice",
        email: "alice@example.test",
        loggedInAt: "2026-07-27T00:00:00.000Z"
      });
      return value;
    })();
    const out = collector();

    expect(await accountCommand(["org", "members"], { stdout: out.stream, store, fetch: server.impl })).toBe(0);
    expect(await accountCommand(["org", "members", "invite", "bob@example.test", "--role", "admin"], { stdout: out.stream, store, fetch: server.impl })).toBe(0);
    expect(await accountCommand(["org", "members", "role", "acct-bob", "member", "--yes"], { stdout: out.stream, store, fetch: server.impl })).toBe(0);
    expect(await accountCommand(["org", "members", "remove", "acct-bob", "--yes"], { stdout: out.stream, store, fetch: server.impl })).toBe(0);

    const governanceCalls = server.seen.filter((request) => request.url.includes("/auth/orgs/org-team/"));
    expect(governanceCalls.map((request) => [request.method, request.url, request.body])).toEqual([
      ["GET", "http://omega.test/auth/orgs/org-team/members", undefined],
      ["POST", "http://omega.test/auth/orgs/org-team/invites", { email: "bob@example.test", role: "admin", manualDelivery: true }],
      ["PATCH", "http://omega.test/auth/orgs/org-team/members/acct-bob", { role: "member" }],
      ["DELETE", "http://omega.test/auth/orgs/org-team/members/acct-bob", undefined]
    ]);
    expect(out.text()).toContain("acct-bob");
    expect(out.text()).toContain("Invitation created");
    expect(out.text()).toContain("Invite token: one-time-invite-secret");
    expect(out.text()).toContain("shown once");
  });

  it("refuses role change and member removal without --yes, sending no mutation and naming target account and org", async () => {
    const server = governanceServer();
    const store = await (async () => {
      const value = tempStore();
      await value.save({
        version: 1,
        serverUrl: "http://omega.test",
        token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
        accountId: "acct-alice",
        email: "alice@example.test",
        loggedInAt: "2026-07-27T00:00:00.000Z"
      });
      return value;
    })();
    const roleErr = collector();
    const removeErr = collector();

    expect(await accountCommand(["org", "members", "role", "acct-bob", "owner"], { stdout: collector().stream, stderr: roleErr.stream, store, fetch: server.impl })).toBe(2);
    expect(roleErr.text()).toContain("--yes");
    expect(roleErr.text()).toContain("acct-bob");
    expect(roleErr.text()).toContain("Alice team");
    expect(roleErr.text()).toContain("org-team");

    expect(await accountCommand(["org", "members", "remove", "acct-bob"], { stdout: collector().stream, stderr: removeErr.stream, store, fetch: server.impl })).toBe(2);
    expect(removeErr.text()).toContain("--yes");
    expect(removeErr.text()).toContain("acct-bob");
    expect(removeErr.text()).toContain("Alice team");
    expect(removeErr.text()).toContain("org-team");

    const mutations = server.seen.filter((request) => request.method !== "GET");
    expect(mutations).toEqual([]);
  });

  it("lets the server deny a non-admin instead of guessing authorization locally", async () => {
    const server = governanceServer({ denyMutations: true });
    const store = await (async () => {
      const value = tempStore();
      await value.save({
        version: 1,
        serverUrl: "http://omega.test",
        token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
        accountId: "acct-member",
        email: "member@example.test",
        loggedInAt: "2026-07-27T00:00:00.000Z"
      });
      return value;
    })();
    const err = collector();

    expect(await accountCommand(["org", "members", "invite", "bob@example.test"], { stdout: collector().stream, stderr: err.stream, store, fetch: server.impl })).toBe(2);
    expect(err.text()).toContain("Only an owner or admin may manage members");
    expect(server.seen.some((request) => request.method === "POST" && request.url.endsWith("/auth/orgs/org-team/invites"))).toBe(true);
  });

  it("exits 1 when attachment fails with 401 and rejects blank targets or duplicate --role before any request", async () => {
    const seen: string[] = [];
    const expiredFetch = async (url: string): Promise<Response> => {
      seen.push(url);
      return new Response(JSON.stringify({ error: { message: "Session expired." } }), {
        status: 401,
        headers: { "content-type": "application/json" }
      });
    };
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "http://omega.test",
      token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
      accountId: "acct-alice",
      email: "alice@example.test",
      loggedInAt: "2026-07-27T00:00:00.000Z"
    });

    const dupErr = collector();
    expect(await accountCommand(["org", "members", "invite", "bob@example.test", "--role", "admin", "--role", "owner"], { stdout: collector().stream, stderr: dupErr.stream, store, fetch: expiredFetch })).toBe(2);
    expect(dupErr.text()).toContain("only be specified once");
    expect(await accountCommand(["org", "members", "invite", "   "], { stdout: collector().stream, stderr: collector().stream, store, fetch: expiredFetch })).toBe(2);
    expect(await accountCommand(["org", "members", "remove", "   "], { stdout: collector().stream, stderr: collector().stream, store, fetch: expiredFetch })).toBe(2);
    expect(seen).toHaveLength(0);

    const authErr = collector();
    expect(await accountCommand(["org", "members", "list"], { stdout: collector().stream, stderr: authErr.stream, store, fetch: expiredFetch })).toBe(1);
    expect(authErr.text()).not.toContain(SESSION_TOKEN);
  });

  it("refuses dot-segment account ids in remove and role before any HTTP request", async () => {
    const seen: string[] = [];
    const spyFetch = async (url: string): Promise<Response> => {
      seen.push(url);
      return new Response("unexpected", { status: 500 });
    };
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "http://omega.test",
      token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
      accountId: "acct-alice",
      email: "alice@example.test",
      loggedInAt: "2026-07-27T00:00:00.000Z"
    });

    for (const args of [
      ["org", "members", "remove", ".."],
      ["org", "members", "remove", "."],
      ["org", "members", "remove", " .. "],
      ["org", "members", "role", "..", "member"],
      ["org", "members", "role", ".", "admin"]
    ]) {
      const err = collector();
      expect(await accountCommand(args, { stdout: collector().stream, stderr: err.stream, store, fetch: spyFetch })).toBe(2);
      expect(err.text()).toContain("Invalid account id");
    }
    expect(seen).toHaveLength(0);
  });
});

describe("omega account logout", () => {
  it("removes the local session and does not claim server-side revocation", async () => {
    const out = collector();
    const store = tempStore();
    await store.save({
      version: 1,
      serverUrl: "http://omega.test",
      token: new RedactedSecret(SESSION_TOKEN),
      accountId: "acct-alice",
      email: "alice@example.test",
      loggedInAt: "2026-07-27T00:00:00.000Z"
    });

    expect(await accountCommand(["logout"], { stdout: out.stream, store })).toBe(0);
    expect(await store.load()).toBeUndefined();
    expect(out.text()).toContain("not revoked server-side");
  });

  it("is honest when there was nothing to sign out of", async () => {
    const out = collector();
    expect(await accountCommand(["logout"], { stdout: out.stream, store: tempStore() })).toBe(0);
    expect(out.text()).toContain("nothing to sign out");
  });
});

describe("account session store", () => {
  it("refuses to load a group-readable credential file", async () => {
    const store = tempStore();
    writeFileSync(store.file, JSON.stringify({ version: 1 }), { mode: 0o644 });

    await expect(store.load()).rejects.toThrow(/group\/other-accessible/);
  });

  it("treats a truncated or foreign file as signed out rather than half-loaded", async () => {
    const store = tempStore();
    writeFileSync(store.file, JSON.stringify({ version: 1, serverUrl: "http://omega.test" }), { mode: 0o600 });
    expect(await store.load()).toBeUndefined();

    writeFileSync(store.file, "not json at all", { mode: 0o600 });
    expect(await store.load()).toBeUndefined();
  });
});

describe("omega account help", () => {
  it("distinguishes itself from the model-vendor login", async () => {
    const out = collector();
    expect(await accountCommand(["help"], { stdout: out.stream })).toBe(0);
    expect(out.text()).toContain("`omega login` is a different command");
  });
});
