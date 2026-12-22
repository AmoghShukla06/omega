/**
 * THE ATTACHED RUN — `omega account run` / `watch` / `usage`, which are what make the TUI login an
 * attachment rather than a report.
 *
 * The end-to-end proof measured the gap these close. A real, answered, paid-for `omega chat` turn on a
 * live deployment left the server's ledger unchanged at two events and the server's memory tree unchanged
 * at four nodes, none of them from that turn: the loop ran in the terminal's own process, so the org's
 * memory layer never saw it, the meter never saw it, and the server-side scope boundary had nothing to
 * hold. `omega account run` submits the turn to the daemon instead.
 *
 * Four properties are load-bearing, and each has a test below:
 *
 *   1. The client sends a Bearer and a prompt. Not an org, not a scope, not an account id, not a billing
 *      account. Everything else is resolved server-side from the credential.
 *   2. Every number printed came from the server that charged it. Nothing here multiplies tokens by a
 *      rate — a terminal that computes its own price is a terminal that can disagree with the invoice.
 *   3. The usage read is keyed on the billing account THE ATTACHMENT named, re-read live, never on a
 *      stored hint and never on anything the user typed.
 *   4. A watch that times out reports that the run is still going. Reporting a failure that did not
 *      happen is how a user kills work that was about to succeed.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { accountCommand } from "../account-command.js";
import { OmegaAccountStore } from "./session-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { fetchUsage, runAttached, watchRun } from "./run-client.js";
import { AccountAuthError } from "./attach-client.js";

const SESSION_TOKEN = "omega_sess_attached-run-secret-value";
const SERVER = "http://omega.test";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function signedInStore(): Promise<OmegaAccountStore> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-attached-run-"));
  roots.push(root);
  const store = new OmegaAccountStore({ dir: root });
  await store.save({
    version: 1,
    serverUrl: SERVER,
    token: new RedactedSecret(SESSION_TOKEN, "omega-account-session"),
    accountId: "acct-alice",
    email: "alice@example.test",
    loggedInAt: "2026-07-28T00:00:00.000Z",
    // Deliberately WRONG hints. Nothing below may read them.
    orgIdHint: "org-stale",
    orgNameHint: "Stale name"
  });
  return store;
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
  billingAccountId: "org-team",
  memory: {
    id: "org:org-team",
    kind: "org",
    tenantId: "acct-alice",
    orgId: "org-team",
    readable: true,
    runScope: { id: "tenant-10-acct-alice-workspace-7-ws-team-scope-omega-workspace-default-abc-scope", workspaceId: "ws-team", agentId: "omega-workspace-default-abc" }
  },
  rateCardVersion: "2026-07-27.v1",
  models: [{ modelId: "claude-sonnet-4-6", access: "omega_served", rate: { inputPer1MUsd: 3, outputPer1MUsd: 15, provisional: false, source: "card" } }],
  notices: ["byo_not_wired"]
};

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: Record<string, unknown>;
}

/**
 * A daemon that accepts a run, reports it `running` for `pendingPolls` reads, then terminal. Records
 * every request verbatim so the tests can assert what the client did NOT send.
 */
function fakeDaemon(options: {
  readonly pendingPolls?: number;
  readonly terminal?: Record<string, unknown>;
  readonly usage?: Record<string, unknown>;
  readonly conversationStatus?: number;
} = {}) {
  const seen: Seen[] = [];
  let polls = 0;
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value])
    );
    const method = init?.method ?? "GET";
    seen.push({
      url,
      method,
      headers,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {})
    });
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (url.endsWith("/auth/cli/session")) return json(ATTACHMENT);
    if (url.endsWith("/workspace/conversations") && method === "POST") {
      // THE ROUTE'S REAL SHAPE, copied from a live daemon: the record is nested under `conversation`,
      // beside a `firstMessage`. A client that reads `id` off the top level finds nothing and reports
      // "the server started a run it did not name" — about a run that started, and is now unwatched.
      return json({
        conversation: { id: "conv_live", status: "active", phase: "queued", managedExecution: { taskId: "task_live" } },
        firstMessage: { id: "msg_1", role: "user", text: "what is 17 * 23?" }
      }, 201);
    }
    if (url.includes("/workspace/conversations/")) {
      if (options.conversationStatus !== undefined) return json({ error: { message: "nope" } }, options.conversationStatus);
      polls += 1;
      if (polls <= (options.pendingPolls ?? 0)) {
        return json({ conversation: { id: "conv_live", status: "running", phase: "executing", costUsd: 0, tokens: 0 }, messages: [] });
      }
      // Also the real shape: `messages`, not `turns`, and the assistant's role is spelled `agent`.
      return json(options.terminal ?? {
        conversation: {
          id: "conv_live",
          status: "done",
          phase: "done",
          costUsd: 0.0345,
          tokens: 9_500,
          managedExecution: { taskId: "task_live" }
        },
        messages: [
          { id: "msg_1", role: "user", text: "what is 17 * 23?" },
          { id: "msg_2", role: "agent", text: "391" }
        ]
      });
    }
    if (url.includes("/usage/attribution")) {
      // The real route REFUSES a window-less read with a coded 400, and names the dimension `by`. The
      // fake refuses identically, so a client that forgets either is caught here rather than on a live
      // deployment.
      const query = new URL(url).searchParams;
      if (query.get("start") === null || query.get("end") === null) {
        return json({ error: { code: "validation", message: "This route requires ISO `start` and `end` query params (a [start, end) window)." } }, 400);
      }
      if (query.get("by") !== "model") {
        return json({ error: { code: "validation", message: "Unknown breakdown dimension." } }, 400);
      }
      return json(options.usage ?? {
        period: { start: "2026-07-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" },
        totals: { costMicroUsd: 34_500, tokens: 9_500, runs: 1 },
        rows: [{ key: "claude-sonnet-4-6", costMicroUsd: 34_500, tokens: 9_500, events: 1 }]
      });
    }
    return json({ error: { message: "unexpected route" } }, 404);
  };
  return { impl, seen };
}

const noSleep = { sleep: async () => undefined };

describe("omega account run", () => {
  it("submits the turn to the SERVER and prints the server's own cost, not a local estimate", async () => {
    const out = collector();
    const daemon = fakeDaemon({ pendingPolls: 1 });

    const code = await accountCommand(["run", "what is 17 * 23?"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: daemon.impl
    });

    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("391");
    expect(text).toContain("conv_live");
    expect(text).toContain("task_live");
    // The exact figure the server recorded, at full precision — a sub-cent charge rendered as $0.00 is
    // how a month of real spend disappears.
    expect(text).toContain("$0.034500");
    expect(text).toContain("9,500 tokens");
    expect(text).toContain("as recorded by the server");
    // And it names the ledger the money landed on, so the next command is obvious.
    expect(text).toContain("org-team");
  });

  it("does not pass the internal-rate meter off as the bill", async () => {
    // Two numbers exist for one run: this figure (what the run cost Omega at Omega's own internal
    // rate) and the invoice, which settles later and is $0 on an included/BYO plan. Printed with no
    // label beside an `omega account usage` reading $0.00, the customer's only reading is that their
    // charge was lost. Both facts must be on the page, in the same words the console's CostMeter uses.
    const out = collector();

    await accountCommand(["run", "what is 17 * 23?"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon({ pendingPolls: 1 }).impl
    });

    const text = out.text();
    expect(text).toContain("Omega's internal-rate meter");
    expect(text).toContain("not the bill");
    // Where the money actually settles, and why the two figures can differ.
    expect(text).toContain("what you are billed settles in `omega account usage`");
    expect(text).toContain("included or bring-your-own-key plan that is $0");
    // The sweep note stays: a ledger that has not caught up has not lost the charge.
    expect(text).toContain("take up to a minute to appear there");
  });

  it("sends a Bearer and a prompt — no org, scope, account or billing id from the client", async () => {
    const daemon = fakeDaemon();

    await accountCommand(["run", "hello"], {
      stdout: collector().stream,
      store: await signedInStore(),
      fetch: daemon.impl
    });

    const submit = daemon.seen.find((request) => request.method === "POST" && request.url.endsWith("/workspace/conversations"));
    expect(submit).toBeDefined();
    expect(submit!.body).toEqual({ input: "hello" });
    // An idempotency key is required by the route and must be per-request: a reused key would make a
    // retried submit one run, and a missing one would make it two.
    expect(submit!.headers["idempotency-key"]).toMatch(/^omega-cli-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(submit!.headers.authorization).toBe(`Bearer ${SESSION_TOKEN}`);
    const sent = JSON.stringify(daemon.seen.map((request) => ({ url: request.url, body: request.body })));
    expect(sent).not.toContain("org-stale");
    expect(sent).not.toContain("acct-alice");
    expect(sent).not.toContain("org-team");
  });

  it("declares which SURFACE it is, so terminal spend is attributable at all", async () => {
    // A TUI turn and a chat turn arrive at the same route with the same payload, so the server cannot
    // tell them apart and does not guess: without this header every terminal charge lands in the
    // rollup's "not recorded on the event" row. Measured that way in the end-to-end pricing proof —
    // one unattributed row, and it was this command's.
    const daemon = fakeDaemon();

    await accountCommand(["run", "hello"], {
      stdout: collector().stream,
      store: await signedInStore(),
      fetch: daemon.impl
    });

    const submit = daemon.seen.find((request) => request.method === "POST" && request.url.endsWith("/workspace/conversations"));
    expect(submit!.headers["x-omega-surface"]).toBe("tui");
    // It is a claim about THIS CLIENT and nothing else: no org, scope or account rides with it, and the
    // value is one the server permits a client to make (`CLIENT_DECLARABLE_SURFACES`).
    expect(submit!.body).toEqual({ input: "hello" });
  });

  it("passes the triggering identity in the remote run header", async () => {
    const daemon = fakeDaemon();

    await accountCommand(["run", "hello"], {
      stdout: collector().stream,
      env: { GITHUB_ACTOR: "release-bot" },
      store: await signedInStore(),
      fetch: daemon.impl
    });

    const submit = daemon.seen.find((request) => request.method === "POST" && request.url.endsWith("/workspace/conversations"));
    expect(JSON.parse(submit!.headers["x-omega-initiator"]!)).toEqual({
      kind: "automation",
      id: "release-bot",
      source: "github-actions"
    });
  });

  it("says where the memory and the money will go BEFORE the run, not after", async () => {
    const out = collector();

    await accountCommand(["run", "hello"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon().impl
    });

    const text = out.text();
    const memoryAt = text.indexOf("org:org-team");
    const answerAt = text.indexOf("391");
    expect(memoryAt).toBeGreaterThan(-1);
    expect(memoryAt).toBeLessThan(answerAt);
    // BOTH addresses: the layer you are authorized under, and the exact scope the run writes to. Printing
    // only the first is what made a customer filter on their own memory address and read `total: 0`.
    expect(text).toContain("runs write to tenant-10-acct-alice-workspace-7-ws-team-scope");
  });

  it("never prints the session token", async () => {
    const out = collector();
    await accountCommand(["run", "hello"], { stdout: out.stream, store: await signedInStore(), fetch: fakeDaemon().impl });
    expect(out.text()).not.toContain(SESSION_TOKEN);
  });

  it("refuses without a prompt, and without a session, instead of submitting something empty", async () => {
    const err = collector();
    expect(
      await accountCommand(["run"], { stdout: collector().stream, stderr: err.stream, store: await signedInStore(), fetch: fakeDaemon().impl })
    ).toBe(2);
    expect(err.text()).toContain("A prompt is required");

    const out = collector();
    const empty = mkdtempSync(path.join(tmpdir(), "omega-attached-run-empty-"));
    roots.push(empty);
    expect(
      await accountCommand(["run", "hello"], { stdout: out.stream, store: new OmegaAccountStore({ dir: empty }), fetch: fakeDaemon().impl })
    ).toBe(1);
    expect(out.text()).toContain("omega account login");
  });

  it("finds the prompt after a flag and its value", async () => {
    const daemon = fakeDaemon();
    await accountCommand(["run", "--agent", "researcher", "the real prompt"], {
      stdout: collector().stream,
      store: await signedInStore(),
      fetch: daemon.impl
    });
    const submit = daemon.seen.find((request) => request.method === "POST");
    expect(submit!.body).toEqual({ input: "the real prompt", agentId: "researcher" });
  });
});

describe("omega account usage", () => {
  it("reads the ledger the ATTACHMENT names, live — never the stored hint", async () => {
    const out = collector();
    const daemon = fakeDaemon();

    const code = await accountCommand(["usage"], { stdout: out.stream, store: await signedInStore(), fetch: daemon.impl });

    expect(code).toBe(0);
    const read = daemon.seen.find((request) => request.url.includes("/usage/attribution"));
    expect(read!.url).toContain(`${SERVER}/billing/accounts/org-team/usage/attribution?`);
    expect(read!.url).not.toContain("org-stale");
    // The window the route demands, as a real `[start, end)` month — not omitted, not invented per call.
    const query = new URL(read!.url).searchParams;
    expect(query.get("by")).toBe("model");
    expect(query.get("start")).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    expect(new Date(query.get("end")!).getTime()).toBeGreaterThan(new Date(query.get("start")!).getTime());
    expect(out.text()).toContain("claude-sonnet-4-6");
    expect(out.text()).toContain("$0.03");
  });

  it("says a period is EMPTY rather than showing a zero it did not measure", async () => {
    const out = collector();
    await accountCommand(["usage"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon({ usage: { period: {}, totals: {}, rows: [] } }).impl
    });
    expect(out.text()).toContain("No metered usage in this period yet.");
  });

  it("renders a sub-cent charge at full precision instead of rounding it to nothing", async () => {
    const usage = await fetchUsage(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "org-team", fakeDaemon({
      usage: { period: {}, totals: { costMicroUsd: 1_200, tokens: 400, runs: 1 }, rows: [{ key: "claude-haiku-4-5", costMicroUsd: 1_200, tokens: 400, events: 1 }] }
    }).impl);
    expect(usage.totalCostMicroUsd).toBe(1_200);

    const out = collector();
    await accountCommand(["usage"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon({
        usage: { period: {}, totals: { costMicroUsd: 1_200, tokens: 400, runs: 1 }, rows: [{ key: "claude-haiku-4-5", costMicroUsd: 1_200, tokens: 400, events: 1 }] }
      }).impl
    });
    expect(out.text()).toContain("$0.001200");
    expect(out.text()).not.toContain("$0.00 ");
  });

  it("names spend it cannot attribute rather than dropping it", async () => {
    const usage = await fetchUsage(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "org-team", fakeDaemon({
      usage: { period: {}, totals: { costMicroUsd: 500, tokens: 10, runs: 1 }, rows: [{ costMicroUsd: 500, tokens: 10, events: 1 }] }
    }).impl);
    expect(usage.byModel[0]?.modelId).toBe("(no model recorded)");
  });

  it("prints the server's subject statement verbatim when the daemon carries one", async () => {
    // `subject.statement` is the route's own wording for WHOSE usage this is ("Every member's usage on
    // billing account …" vs "Your own usage only (member …)"). The console shows it; a terminal that
    // prints the bare id instead drops the one fact that tells the reader what the numbers cover.
    const statement = "Every member's usage on billing account org-team";
    const out = collector();

    const code = await accountCommand(["usage"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon({
        usage: {
          subject: { kind: "billing_account", statement },
          period: { start: "2026-07-01T00:00:00.000Z", end: "2026-08-01T00:00:00.000Z" },
          totals: { costMicroUsd: 34_500, tokens: 9_500, runs: 1 },
          rows: [{ key: "claude-sonnet-4-6", costMicroUsd: 34_500, tokens: 9_500, events: 1 }]
        }
      }).impl
    });

    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain(statement);
    // The statement already names the account; keeping the bare-id headline beside it would assert the
    // subject twice.
    expect(text).not.toContain("Usage for org-team");
  });

  it("falls back to the bare billing-account headline when an older daemon carries no statement", async () => {
    const out = collector();

    const code = await accountCommand(["usage"], {
      stdout: out.stream,
      store: await signedInStore(),
      fetch: fakeDaemon().impl
    });

    expect(code).toBe(0);
    expect(out.text()).toContain("Usage for org-team");
  });
});

describe("runAttached / watchRun", () => {
  it("reports a watch timeout as STILL RUNNING, and does not claim the run failed or was stopped", async () => {
    let now = 0;
    await expect(
      runAttached(
        SERVER,
        new RedactedSecret(SESSION_TOKEN, "s"),
        { prompt: "long one" },
        fakeDaemon({ pendingPolls: 1_000 }).impl,
        { timeoutMs: 10, pollIntervalMs: 1, ...noSleep, now: () => (now += 20) }
      )
    ).rejects.toThrow(/was NOT stopped/);
  });

  it("keeps watching until the server says terminal, then returns the server's numbers", async () => {
    const run = await watchRun(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "conv_live", fakeDaemon({ pendingPolls: 3 }).impl, {
      pollIntervalMs: 1,
      ...noSleep
    });
    expect(run).toMatchObject({ conversationId: "conv_live", status: "done", answer: "391", costUsd: 0.0345, tokens: 9_500, taskId: "task_live" });
  });

  it("still finds the answer when the server names its messages `turns` and its author `assistant`", async () => {
    // The two shapes are read because both have shipped. This is the older one; the fixture above is the
    // live one. Neither may cost the user their answer.
    const run = await watchRun(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "conv_live", fakeDaemon({
      terminal: {
        conversation: { id: "conv_live", status: "done", costUsd: 0.01, tokens: 100 },
        turns: [{ role: "user", text: "q" }, { role: "assistant", text: "the older shape's answer" }]
      }
    }).impl, noSleep);
    expect(run.answer).toBe("the older shape's answer");
  });

  it("prints the cost even when it cannot find an answer to print", async () => {
    // A moved field must cost the answer LINE, not the money line under it. Silence about the answer is
    // recoverable; silence about the charge is the defect class this whole lane exists to close.
    const run = await watchRun(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "conv_live", fakeDaemon({
      terminal: { conversation: { id: "conv_live", status: "done", costUsd: 0.02, tokens: 500 }, somethingElse: [] }
    }).impl, noSleep);
    expect(run.answer).toBeUndefined();
    expect(run.costUsd).toBe(0.02);
    expect(run.tokens).toBe(500);
  });

  it("relays the server's own words on a refusal instead of guessing at one", async () => {
    await expect(
      watchRun(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "conv_live", fakeDaemon({ conversationStatus: 403 }).impl, noSleep)
    ).rejects.toBeInstanceOf(AccountAuthError);
  });

  it("tells the user to sign in again when the session is no longer valid", async () => {
    const impl = async (): Promise<Response> => new Response("", { status: 401 });
    await expect(
      watchRun(SERVER, new RedactedSecret(SESSION_TOKEN, "s"), "conv_live", impl, noSleep)
    ).rejects.toThrow(/omega account login/);
  });
});
