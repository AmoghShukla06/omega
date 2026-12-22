// SBAP review fixes in the serve lane: thread scope on script records, store hygiene, the text/sha binding and receipts.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalActor, ScriptApprovalRegisterRequest } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { encodeServeAuthUser, type ServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import {
  SCRIPT_APPROVAL_AUDIT_LIMIT,
  SCRIPT_APPROVAL_OWNER_PENDING_LIMIT,
  ScriptApprovalStore,
} from "./script-approvals.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const SCRIPT = "return 1;";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const NONCE = Buffer.from("session-nonce-one".padEnd(32, "x")).toString("base64url");
const ALICE = {
  identity: "alice",
  permissions: ["runs:update", "runs:create", "runs:read"],
  display: { name: "Alice Doe" },
} satisfies ServeAuthUser;
const encoded = encodeServeAuthUser(ALICE);
if (!("value" in encoded)) throw new Error("unencodable");
const alice = { "x-omega-actor": "user:alice", "x-omega-auth-user": encoded.value };

let server: StudioServerHandle;
let dev: StudioDevStore;
async function serve() {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-sbapfix-"));
  const project: StudioProject = {
    name: "sbap-fix",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [],
  };
  dev = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"),
    clock: () => new Date(),
  });
  server = await startStudioServer({
    devStore: dev,
    project,
    identity: { mode: "serve", deployment: null, authHandlers: false },
  } as Parameters<typeof startStudioServer>[0]);
  cleanups.push(async () => {
    await server.close();
    dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
}
async function call(
  method: string,
  route: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(server.url + route, {
    method,
    headers: {
      authorization: `Bearer ${server.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as any };
}
const registerBody = (
  threadId?: string,
  text: string | undefined = SCRIPT,
  subjectSha256 = sha(SCRIPT),
) => ({
  sessionId: "s1",
  sessionNonce: NONCE,
  subjectSha256,
  ttlMs: 600_000,
  ...(threadId === undefined ? {} : { threadId }),
  subject: {
    label: "Orchestration script",
    bytes: 9,
    lines: 1,
    ...(text === undefined ? {} : { text }),
  },
});
const scoped = (scope: Record<string, string>) => ({
  ...alice,
  "x-omega-thread-scope": JSON.stringify(scope),
});

describe("sbap-fix serve lane", () => {
  it("hides script records outside a scoped caller's thread scope on list, get, console decide and stream", async () => {
    await serve();
    const thread = await call(
      "POST",
      "/studio/v1/threads",
      { metadata: {} },
      { ...alice, "x-omega-thread-stamp": JSON.stringify({ owner: "alice" }) },
    );
    expect(thread.status).toBeLessThan(300);
    const threadId = thread.body.thread?.id ?? thread.body.id;
    const inScope = (
      await call("POST", "/studio/v1/script-approvals", registerBody(threadId), alice)
    ).body.approval.id as string;
    const noThread = (await call("POST", "/studio/v1/script-approvals", registerBody(), alice)).body
      .approval.id as string;
    const other = scoped({ owner: "bob" }),
      mine = scoped({ owner: "alice" });
    const listed = await call("GET", "/studio/v1/approvals", undefined, other);
    expect(listed.body.approvals).toEqual([]);
    expect(listed.body.pending).toBe(0);
    expect((await call("GET", `/studio/v1/approvals/${inScope}`, undefined, other)).status).toBe(
      404,
    );
    expect(
      (
        await call(
          "POST",
          `/studio/v1/approvals/${inScope}/decide`,
          { decision: "deny", reason: "no" },
          other,
        )
      ).status,
    ).toBe(404);
    const own = await call("GET", "/studio/v1/approvals", undefined, mine);
    expect(own.body.approvals.map((a: any) => a.id)).toEqual([inScope]);
    expect(own.body.pending).toBe(1);
    expect((await call("GET", `/studio/v1/approvals/${noThread}`, undefined, mine)).status).toBe(
      404,
    );
    expect((await call("GET", `/studio/v1/approvals/${inScope}`, undefined, mine)).status).toBe(
      200,
    );
    expect(
      (await call("GET", `/studio/v1/approvals`, undefined, alice)).body.approvals,
    ).toHaveLength(2);
    const live = await fetch(`${server.url}/studio/v1/approvals/stream`, {
      headers: { authorization: `Bearer ${server.token}`, ...other },
    });
    const reader = live.body!.getReader();
    await call("POST", "/studio/v1/script-approvals", registerBody(threadId), alice);
    const read = Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 400)),
    ]);
    const chunk = await read;
    await reader.cancel();
    expect(
      chunk === null ||
        !new TextDecoder().decode((chunk as any).value).includes("approval.requested"),
    ).toBe(true);
  });

  it("refuses register when subject.text does not hash to subjectSha256", async () => {
    await serve();
    const bad = await call(
      "POST",
      "/studio/v1/script-approvals",
      registerBody(undefined, "return 2;"),
      alice,
    );
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.field).toBe("subject.text");
    expect(
      (await call("POST", "/studio/v1/script-approvals", registerBody(undefined, undefined), alice))
        .status,
    ).toBe(201);
  });

  it("a console decide on a script record leaves a value-free write receipt", async () => {
    await serve();
    const id = (await call("POST", "/studio/v1/script-approvals", registerBody(), alice)).body
      .approval.id as string;
    const decided = await call(
      "POST",
      `/studio/v1/approvals/${id}/decide`,
      { decision: "deny", reason: "SECRET-REASON-TEXT" },
      alice,
    );
    expect(decided.status).toBe(200);
    const receipts = JSON.stringify(
      (await call("GET", "/studio/v1/receipts", undefined, alice)).body,
    );
    expect(receipts).toContain("decideApproval");
    expect(receipts).not.toContain("SECRET-REASON-TEXT");
    expect(receipts).not.toContain(SCRIPT);
  });
});

describe("sbap-fix store hygiene", () => {
  const req = (): ScriptApprovalRegisterRequest => ({
    sessionId: "s",
    sessionNonce: NONCE,
    subjectSha256: sha(SCRIPT),
    ttlMs: 60_000,
    subject: { label: "l", bytes: 9, lines: 1, text: SCRIPT },
  });
  const actor: ApprovalActor = { kind: "user", display: "A", id: "user:a" };
  it("caps the audit trail and refuses past the per-owner pending cap with 400", () => {
    const store = new ScriptApprovalStore(() => new Date("2026-11-30T10:00:00Z"));
    const owner = { id: "a", actor };
    for (let i = 0; i < SCRIPT_APPROVAL_OWNER_PENDING_LIMIT; i += 1) store.register(owner, req());
    expect(() => store.register(owner, req())).toThrow(expect.objectContaining({ status: 400 }));
    store.register({ id: "b", actor }, req());
    for (let i = 0; i < SCRIPT_APPROVAL_AUDIT_LIMIT + 5; i += 1) {
      const entry = store.register({ id: "c", actor }, req());
      store.withdraw(entry.id, "cancelled");
    }
    expect(store.audit().length).toBe(SCRIPT_APPROVAL_AUDIT_LIMIT);
  });
});
