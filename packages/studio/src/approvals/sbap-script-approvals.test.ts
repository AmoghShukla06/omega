// SBAP: a chat orchestration-script approval is registered on /studio/v1/approvals and decided there (the Console
// card), through real HTTP against an in-process Studio in serve mode on a file-backed dev store with an injected clock.
// The server only records decisions; no script runs here. Rules (6) to (11) of the design read are pinned by name.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalList, ApprovalRecordV1 } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const SCRIPT = "// fan out\nconst a = 1;\nreturn a;";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SHA = sha(SCRIPT);
const LABEL = "Orchestration script · 33 bytes · 3 lines";
const nonce = (seed: string) => Buffer.from(seed.padEnd(32, "x")).toString("base64url");
const NONCE = nonce("session-nonce-one");
const START = Date.parse("2026-11-30T10:00:00.000Z");
const ROOT = "/studio/v1/script-approvals";

const ALICE = {
  identity: "alice",
  permissions: ["runs:update", "runs:create", "runs:read"],
  display: { name: "Alice Doe" },
} satisfies ServeAuthUser;
const BOB = {
  identity: "bob",
  permissions: ["runs:update", "runs:create", "runs:read"],
  display: { name: "Bob Roe" },
} satisfies ServeAuthUser;

function as(actor: string, user: ServeAuthUser): Record<string, string> {
  const encoded = encodeServeAuthUser(user);
  if (!("value" in encoded)) throw new Error(`unencodable user: ${encoded.refused}`);
  return { "x-omega-actor": actor, "x-omega-auth-user": encoded.value };
}
const alice = as("user:alice", ALICE);
const bob = as("user:bob", BOB);

interface Fixture {
  server: StudioServerHandle;
  store: StudioDevStore;
  clock: { ms: number };
  call: typeof call;
}
let current: { server: StudioServerHandle } | undefined;
async function call<T = any>(
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
  token = true,
) {
  const server = current!.server;
  const response = await fetch(server.url + route, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${server.token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function serve(options: { crossUserApprove?: boolean } = {}): Promise<Fixture> {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-sbap-"));
  const clock = { ms: START };
  const project: StudioProject = {
    name: "sbap-unit",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [],
  };
  const store = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"),
    clock: () => new Date(clock.ms),
  });
  const server = await startStudioServer({
    devStore: store,
    project,
    identity: { mode: "serve", deployment: null, authHandlers: false },
    ...(options.crossUserApprove === undefined
      ? {}
      : { scriptApprovals: { crossUserApprove: options.crossUserApprove } }),
  } as Parameters<typeof startStudioServer>[0]);
  cleanups.push(async () => {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  current = { server };
  return { server, store, clock, call };
}

const registerBody = (overrides: Record<string, unknown> = {}) => ({
  sessionId: "session-1",
  sessionNonce: NONCE,
  subjectSha256: SHA,
  ttlMs: 600_000,
  subject: { label: LABEL, bytes: 33, lines: 3, text: SCRIPT },
  ...overrides,
});
async function register(
  overrides: Record<string, unknown> = {},
  headers: Record<string, string> = alice,
) {
  const answer = await call<{ approval: ApprovalRecordV1 }>(
    "POST",
    ROOT,
    registerBody(overrides),
    headers,
  );
  expect(answer.status).toBe(201);
  return answer.body.approval;
}
const consoleDecide = (
  id: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = alice,
) => call("POST", `/studio/v1/approvals/${encodeURIComponent(id)}/decide`, body, headers);
const terminalDecide = (
  id: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = alice,
) =>
  call(
    "POST",
    `${ROOT}/${encodeURIComponent(id)}/decide`,
    { sessionNonce: NONCE, subjectSha256: SHA, ...body },
    headers,
  );
const wait = (
  id: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = alice,
) =>
  call(
    "POST",
    `${ROOT}/${encodeURIComponent(id)}/wait`,
    { sessionNonce: NONCE, subjectSha256: SHA, waitMs: 0, ...body },
    headers,
  );
const withdraw = (id: string, reason = "disconnected", headers: Record<string, string> = alice) =>
  call(
    "POST",
    `${ROOT}/${encodeURIComponent(id)}/withdraw`,
    { sessionNonce: NONCE, reason },
    headers,
  );
const read = (id: string, headers: Record<string, string> = alice) =>
  call<ApprovalRecordV1>(
    "GET",
    `/studio/v1/approvals/${encodeURIComponent(id)}`,
    undefined,
    headers,
  );
const refusalCode = (body: any): string =>
  String(body?.error?.details?.refusal?.code ?? body?.error?.code ?? "");

async function streamUntil(response: Response, needle: string): Promise<string> {
  const reader = response.body!.getReader();
  let text = "";
  try {
    while (!text.includes(needle)) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    return text;
  } finally {
    await reader.cancel();
  }
}

describe("SBAP script approvals: register, list, get, stream", () => {
  it("register lists the script approval on GET /studio/v1/approvals with the exact record", async () => {
    await serve();
    const created = await register();
    expect(created.id).toMatch(/^osa-[a-z2-7]{16}$/u);
    const list = await call<ApprovalList>("GET", "/studio/v1/approvals", undefined, alice);
    expect(list.status).toBe(200);
    expect(list.body.pending).toBe(1);
    const item = list.body.approvals.find((entry) => entry.id === created.id)!;
    expect(item).toMatchObject({
      schema: "omega.approval/v1",
      kind: "orchestration-script",
      source: "chat",
      runId: "session-1",
      status: "pending",
      risk: "high",
      title: `Run the orchestration script (sha256 ${SHA.slice(0, 12)})`,
      subjectSha256: SHA,
      allowed: ["approve", "deny"],
      onDeny: "stop_run",
      whoMayDecide: { roles: ["runs:update"] },
      times: { requestedAt: "2026-11-30T10:00:00.000Z", expiresAt: "2026-11-30T10:10:00.000Z" },
      subject: { label: LABEL, bytes: 33, lines: 3, text: SCRIPT },
    });
    expect(item.subjectSha256).toBe(sha(SCRIPT));
    const filtered = await call<ApprovalList>(
      "GET",
      "/studio/v1/approvals?kind=orchestration-script&runId=session-1",
      undefined,
      alice,
    );
    expect(filtered.body.approvals.map((entry) => entry.id)).toEqual([created.id]);
  });

  it("GET /studio/v1/approvals/{id} reads the registered record and never returns the session nonce", async () => {
    await serve();
    const created = await register({}, alice);
    const got = await read(created.id);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      id: created.id,
      kind: "orchestration-script",
      status: "pending",
      subjectSha256: SHA,
      subject: { label: LABEL, bytes: 33, lines: 3, text: SCRIPT },
    });
    expect(JSON.stringify(got.body)).not.toContain(NONCE);
    expect(JSON.stringify(created)).not.toContain(NONCE);
    expect(
      (await call("GET", "/studio/v1/approvals/osa-aaaaaaaaaaaaaaaa", undefined, alice)).status,
    ).toBe(404);
  });

  it("the approvals stream emits approval.requested when a script approval registers", async () => {
    await serve();
    const live = await fetch(`${current!.server.url}/studio/v1/approvals/stream`, {
      headers: { authorization: `Bearer ${current!.server.token}`, ...alice },
    });
    const text = streamUntil(live, "approval.requested");
    const created = await register();
    const body = await text;
    expect(body).toContain("event: approval.requested");
    expect(body).toContain(created.id);
    expect(body).toContain(SHA);
  });

  it("refuses an unknown key, a bad nonce and a text that is over 16384 bytes on register", async () => {
    await serve();
    expect((await call("POST", ROOT, registerBody({ extra: 1 }), alice)).status).toBe(400);
    expect((await call("POST", ROOT, registerBody({ sessionNonce: "short" }), alice)).status).toBe(
      400,
    );
    const big = "x".repeat(16385);
    expect(
      (
        await call(
          "POST",
          ROOT,
          registerBody({ subject: { label: LABEL, bytes: 16385, lines: 1, text: big } }),
          alice,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          "POST",
          ROOT,
          registerBody({
            subject: {
              label: LABEL,
              bytes: 33,
              lines: 3,
              text: SCRIPT,
              textWithheld: "unmaskable",
            },
          }),
          alice,
        )
      ).status,
    ).toBe(400);
  });
});

describe("SBAP script approvals: Console decide", () => {
  it("Console decide approve (surface console) resolves the record and the chat's /wait answer echoes id, nonce and sha", async () => {
    await serve();
    const created = await register();
    const decided = await consoleDecide(created.id, { decision: "approve", subjectSha256: SHA });
    expect(decided.status).toBe(200);
    expect(decided.body.approval).toMatchObject({
      id: created.id,
      status: "resolved",
      resolution: {
        decision: "approve",
        surface: "console",
        actor: { kind: "user", display: "Alice Doe", id: expect.stringMatching(/alice/u) },
      },
    });
    const answer = await wait(created.id, { waitMs: 1000 });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      approvalId: created.id,
      sessionNonce: NONCE,
      subjectSha256: SHA,
      status: "resolved",
      resolution: { decision: "approve", surface: "console", actor: { display: "Alice Doe" } },
    });
  });

  it("a deny needs a reason (400), and a deny with a reason resolves the record with that reason", async () => {
    await serve();
    const created = await register();
    const missing = await consoleDecide(created.id, { decision: "deny" });
    // The Console route keeps the approvals convention for a deny with no reason (422); the chat route answers 400.
    expect([400, 422]).toContain(missing.status);
    expect(refusalCode(missing.body)).toBe("APPROVAL_REASON_REQUIRED");
    expect((await read(created.id)).body.status).toBe("pending");
    const denied = await consoleDecide(created.id, { decision: "deny", reason: "not this script" });
    expect(denied.status).toBe(200);
    expect(denied.body.approval).toMatchObject({
      status: "resolved",
      resolution: { decision: "deny", reason: "not this script", surface: "console" },
    });
    expect((await wait(created.id)).body).toMatchObject({
      status: "resolved",
      resolution: { decision: "deny", reason: "not this script" },
    });
  });

  it("a Console decide with a mismatching subjectSha256 is refused 409 APPROVAL_SUBJECT_CHANGED and decides nothing", async () => {
    await serve();
    const created = await register();
    const refused = await consoleDecide(created.id, {
      decision: "approve",
      subjectSha256: "b".repeat(64),
    });
    expect(refused.status).toBe(409);
    expect(refusalCode(refused.body)).toBe("APPROVAL_SUBJECT_CHANGED");
    expect((await read(created.id)).body.status).toBe("pending");
  });

  it("the Console takes only approve and deny on a script record", async () => {
    await serve();
    const created = await register();
    const answer = await consoleDecide(created.id, { decision: "respond", response: "x" });
    expect([400, 403, 409, 422]).toContain(answer.status);
    expect((await read(created.id)).body.status).toBe("pending");
  });

  it("a caller without the bearer token is refused on decide, list and register", async () => {
    await serve();
    const created = await register();
    expect(
      (
        await call(
          "POST",
          `/studio/v1/approvals/${created.id}/decide`,
          { decision: "approve" },
          alice,
          false,
        )
      ).status,
    ).toBe(401);
    expect((await call("GET", "/studio/v1/approvals", undefined, alice, false)).status).toBe(401);
    expect((await call("POST", ROOT, registerBody(), alice, false)).status).toBe(401);
    expect((await read(created.id)).body.status).toBe("pending");
  });
});

describe("SBAP script approvals: first decision wins", () => {
  it("race, terminal first: the terminal decide wins; the Console deny of the other kind is 409, the same decision is a 200 duplicate", async () => {
    await serve();
    const created = await register();
    const first = await terminalDecide(created.id, { decision: "approve" });
    expect(first.status).toBe(200);
    expect(first.body.approval).toMatchObject({
      status: "resolved",
      resolution: { decision: "approve", surface: "terminal" },
    });
    const conflict = await consoleDecide(created.id, { decision: "deny", reason: "too late" });
    expect(conflict.status).toBe(409);
    expect(refusalCode(conflict.body)).toBe("APPROVAL_ALREADY_DECIDED");
    const same = await consoleDecide(created.id, { decision: "approve" });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({
      duplicate: true,
      approval: { resolution: { decision: "approve", surface: "terminal" } },
    });
  });

  it("race, server first: a Console decide then a different terminal decide is 409 and the answer carries the Console decision", async () => {
    await serve();
    const created = await register();
    expect((await consoleDecide(created.id, { decision: "approve" })).status).toBe(200);
    const lost = await terminalDecide(created.id, {
      decision: "deny",
      reason: "Denied in the terminal",
    });
    expect(lost.status).toBe(409);
    expect(refusalCode(lost.body)).toBe("APPROVAL_ALREADY_DECIDED");
    expect(JSON.stringify(lost.body)).toContain("console");
    expect(JSON.stringify(lost.body)).toContain("Alice Doe");
    const same = await terminalDecide(created.id, { decision: "approve" });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({
      duplicate: true,
      approval: { resolution: { surface: "console" } },
    });
  });

  it("a terminal deny needs a reason (400 APPROVAL_REASON_REQUIRED)", async () => {
    await serve();
    const created = await register();
    const refused = await terminalDecide(created.id, { decision: "deny" });
    expect(refused.status).toBe(400);
    expect(refusalCode(refused.body)).toBe("APPROVAL_REASON_REQUIRED");
  });
});

describe("SBAP script approvals: withdrawn", () => {
  it("withdraw on chat exit makes the record withdrawn and a later Console decide is 409", async () => {
    await serve();
    const created = await register();
    const out = await withdraw(created.id, "chat_ended");
    expect(out.status).toBe(200);
    const got = await read(created.id);
    expect(got.body).toMatchObject({ status: "withdrawn", withdrawn: { reason: "chat_ended" } });
    expect(got.body.resolution).toBeUndefined();
    const late = await consoleDecide(created.id, { decision: "approve" });
    expect(late.status).toBe(409);
    expect((await wait(created.id)).body).toMatchObject({
      status: "withdrawn",
      withdrawn: { reason: "chat_ended" },
    });
  });

  it("rule (8): a decide after withdrawn(disconnected) is 409 even after a new register of the same script", async () => {
    await serve();
    const first = await register();
    expect((await withdraw(first.id, "disconnected")).status).toBe(200);
    const second = await register();
    expect(second.id).not.toBe(first.id);
    expect((await consoleDecide(first.id, { decision: "approve" })).status).toBe(409);
    expect((await terminalDecide(first.id, { decision: "approve" })).status).toBe(409);
    expect((await read(first.id)).body.status).toBe("withdrawn");
    expect((await read(second.id)).body.status).toBe("pending");
  });

  it("withdraw on a record that is already decided answers 200 with the record as it is", async () => {
    await serve();
    const created = await register();
    expect((await consoleDecide(created.id, { decision: "deny", reason: "no" })).status).toBe(200);
    const out = await withdraw(created.id, "chat_ended");
    expect(out.status).toBe(200);
    expect((await read(created.id)).body.status).toBe("resolved");
  });
});

describe("SBAP script approvals: rule (9) the chat binding", () => {
  it("a /wait, /decide or /withdraw with a wrong nonce is 404 and decides nothing", async () => {
    await serve();
    const created = await register();
    const wrong = nonce("some-other-session-nonce");
    expect((await wait(created.id, { sessionNonce: wrong })).status).toBe(404);
    expect(
      (await terminalDecide(created.id, { sessionNonce: wrong, decision: "approve" })).status,
    ).toBe(404);
    expect(
      (
        await call(
          "POST",
          `${ROOT}/${created.id}/withdraw`,
          { sessionNonce: wrong, reason: "chat_ended" },
          alice,
        )
      ).status,
    ).toBe(404);
    expect((await wait("osa-aaaaaaaaaaaaaaaa")).status).toBe(404);
    expect((await read(created.id)).body.status).toBe("pending");
  });

  it("a /wait or /decide by another identity holding the right nonce is 404", async () => {
    await serve();
    const created = await register();
    expect((await wait(created.id, {}, bob)).status).toBe(404);
    expect((await terminalDecide(created.id, { decision: "deny", reason: "x" }, bob)).status).toBe(
      404,
    );
    expect((await read(created.id)).body.status).toBe("pending");
  });

  it("a /wait or /decide with a wrong sha is 409 APPROVAL_SUBJECT_CHANGED and decides nothing", async () => {
    await serve();
    const created = await register();
    const other = "c".repeat(64);
    const waited = await wait(created.id, { subjectSha256: other });
    expect(waited.status).toBe(409);
    expect(refusalCode(waited.body)).toBe("APPROVAL_SUBJECT_CHANGED");
    const decided = await terminalDecide(created.id, { subjectSha256: other, decision: "approve" });
    expect(decided.status).toBe(409);
    expect(refusalCode(decided.body)).toBe("APPROVAL_SUBJECT_CHANGED");
    expect((await read(created.id)).body.status).toBe("pending");
  });

  it("/wait of a pending record answers after waitMs with status pending and the binding triple", async () => {
    await serve();
    const created = await register();
    const answer = await wait(created.id, { waitMs: 50 });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      approvalId: created.id,
      sessionNonce: NONCE,
      subjectSha256: SHA,
      status: "pending",
    });
  });
});

describe("SBAP script approvals: rule (10) the TTL", () => {
  it("a decide after the TTL is refused 409 APPROVAL_EXPIRED and the record reads withdrawn", async () => {
    const f = await serve();
    const created = await register({ ttlMs: 5000 });
    f.clock.ms = START + 5001;
    const late = await consoleDecide(created.id, { decision: "approve" });
    expect(late.status).toBe(409);
    expect(refusalCode(late.body)).toBe("APPROVAL_EXPIRED");
    const got = await read(created.id);
    expect(got.body).toMatchObject({ status: "withdrawn", withdrawn: { reason: "expired" } });
    expect((await terminalDecide(created.id, { decision: "approve" })).status).toBe(409);
    expect((await wait(created.id)).body).toMatchObject({
      status: "withdrawn",
      withdrawn: { reason: "expired" },
    });
  });

  it("a terminal decide after the TTL is refused 409 APPROVAL_EXPIRED", async () => {
    const f = await serve();
    const created = await register({ ttlMs: 2000 });
    f.clock.ms = START + 2001;
    const late = await terminalDecide(created.id, { decision: "approve" });
    expect(late.status).toBe(409);
    expect(refusalCode(late.body)).toBe("APPROVAL_EXPIRED");
  });

  it("a decide before the TTL still works", async () => {
    const f = await serve();
    const created = await register({ ttlMs: 5000 });
    f.clock.ms = START + 4000;
    expect((await consoleDecide(created.id, { decision: "approve" })).status).toBe(200);
  });
});

describe("SBAP script approvals: rules (6) and (7) who may approve", () => {
  it("rule (6): another member's approve is 403 APPROVAL_NOT_ALLOWED and their deny works", async () => {
    await serve();
    const created = await register();
    const refused = await consoleDecide(created.id, { decision: "approve" }, bob);
    expect(refused.status).toBe(403);
    expect(refusalCode(refused.body)).toBe("APPROVAL_NOT_ALLOWED");
    expect((await read(created.id)).body.status).toBe("pending");
    const denied = await consoleDecide(
      created.id,
      { decision: "deny", reason: "Bob stops it" },
      bob,
    );
    expect(denied.status).toBe(200);
    expect(denied.body.approval).toMatchObject({
      status: "resolved",
      resolution: {
        decision: "deny",
        reason: "Bob stops it",
        surface: "console",
        actor: { id: expect.stringMatching(/bob/u), display: "Bob Roe" },
      },
    });
  });

  it("rule (6): the owner sees allowed [approve, deny] and another member sees [deny], on list and on get", async () => {
    await serve();
    const created = await register();
    expect(created.allowed).toEqual(["approve", "deny"]);
    const ownerList = await call<ApprovalList>("GET", "/studio/v1/approvals", undefined, alice);
    const memberList = await call<ApprovalList>("GET", "/studio/v1/approvals", undefined, bob);
    expect(ownerList.body.approvals.find((item) => item.id === created.id)?.allowed).toEqual([
      "approve",
      "deny",
    ]);
    expect(memberList.body.approvals.find((item) => item.id === created.id)?.allowed).toEqual([
      "deny",
    ]);
    expect((await read(created.id, alice)).body.allowed).toEqual(["approve", "deny"]);
    expect((await read(created.id, bob)).body.allowed).toEqual(["deny"]);
  });

  it("rule (6): the cross-user opt-in lets another member approve; it is off by default", async () => {
    await serve({ crossUserApprove: true });
    const created = await register();
    expect((await read(created.id, bob)).body.allowed).toEqual(["approve", "deny"]);
    expect((await consoleDecide(created.id, { decision: "approve" }, bob)).status).toBe(200);
  });

  it("the decider comes from the authenticated identity, not the body", async () => {
    await serve();
    const created = await register();
    const decided = await consoleDecide(created.id, {
      decision: "approve",
      actor: { kind: "user", display: "Mallory", id: "mallory" },
      display: "Mallory",
    });
    if (decided.status === 200) expect(JSON.stringify(decided.body)).not.toContain("Mallory");
    else expect(decided.status).toBe(400);
  });

  it("rule (7): a textWithheld record offers deny only to everyone and approve is 403", async () => {
    await serve();
    const created = await register({
      subject: { label: LABEL, bytes: 20000, lines: 3, textWithheld: "too_large" },
    });
    expect(created.allowed).toEqual(["deny"]);
    expect(created.subject).toMatchObject({ textWithheld: "too_large" });
    expect(created.subject.text).toBeUndefined();
    expect((await read(created.id, alice)).body.allowed).toEqual(["deny"]);
    expect((await read(created.id, bob)).body.allowed).toEqual(["deny"]);
    for (const who of [alice, bob]) {
      const refused = await consoleDecide(created.id, { decision: "approve" }, who);
      expect(refused.status).toBe(403);
    }
    expect(
      (await consoleDecide(created.id, { decision: "deny", reason: "cannot read it" }, bob)).status,
    ).toBe(200);
  });

  it("rule (7): an unmaskable record also offers deny only, and the cross-user opt-in does not add approve", async () => {
    await serve({ crossUserApprove: true });
    const created = await register({
      subject: { label: LABEL, bytes: 33, lines: 3, textWithheld: "unmaskable" },
    });
    expect((await read(created.id, bob)).body.allowed).toEqual(["deny"]);
    expect((await consoleDecide(created.id, { decision: "approve" }, bob)).status).toBe(403);
  });
});

describe("SBAP script approvals: rule (11) audit", () => {
  it("writes one value-free audit event per decision, withdrawal and expiry", async () => {
    const f = await serve();
    const { studioScriptApprovals } = await import("./script-approvals.js");
    const store = (
      studioScriptApprovals as (state: unknown) => { audit(): readonly Record<string, unknown>[] }
    )(f.store);
    const approved = await register();
    expect((await consoleDecide(approved.id, { decision: "approve" })).status).toBe(200);
    expect((await consoleDecide(approved.id, { decision: "approve" })).status).toBe(200); // duplicate: no second event
    const denied = await register({ sessionId: "session-2" });
    expect(
      (await terminalDecide(denied.id, { decision: "deny", reason: "SECRET-REASON-TEXT" })).status,
    ).toBe(200);
    const withdrawn = await register({ sessionId: "session-3" });
    expect((await withdraw(withdrawn.id, "chat_ended")).status).toBe(200);
    const expired = await register({ sessionId: "session-4", ttlMs: 1000 });
    f.clock.ms = START + 1001;
    expect((await consoleDecide(expired.id, { decision: "approve" })).status).toBe(409);
    const events = store.audit();
    expect(events).toHaveLength(4);
    const by = (id: string) => events.filter((event) => event.approvalId === id);
    expect(by(approved.id)).toEqual([
      expect.objectContaining({
        kind: "approved",
        subjectSha256: SHA,
        actorId: expect.stringMatching(/alice/u),
        surface: "console",
        at: expect.any(String),
      }),
    ]);
    expect(by(denied.id)).toEqual([
      expect.objectContaining({
        kind: "denied",
        subjectSha256: SHA,
        actorId: expect.stringMatching(/alice/u),
        surface: "terminal",
      }),
    ]);
    expect(by(withdrawn.id)).toEqual([
      expect.objectContaining({ kind: "withdrawn", subjectSha256: SHA, surface: "chat" }),
    ]);
    expect(by(expired.id)).toEqual([
      expect.objectContaining({ kind: "expired", subjectSha256: SHA, surface: "server" }),
    ]);
    const dump = JSON.stringify(events);
    expect(dump).not.toContain("SECRET-REASON-TEXT");
    expect(dump).not.toContain("const a = 1");
    expect(dump).not.toContain(NONCE);
  });
});
