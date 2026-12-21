// SBAP: the chat side of a script approval that is also registered on a served Core. The HTTP client is tested
// against a fake Studio fetch written here (the spec's section 5 API); the race is tested with a scripted approval so
// each ordering (server first, terminal first, Console wins the CAS, disconnect, TTL, replay) is exact. No model, no
// network and no real terminal.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// The first import transforms the module graph, which can take longer than the default timeout.
vi.setConfig({ testTimeout: 30_000 });
const loadModule = () => import("./orchestration-script-remote-approval.js");

const SERVER = "http://127.0.0.1:4555";
const TOKEN = "fixture-runs-token-Zq8xV2mN7pL4kR9tW3yB";
const TOKEN_FILE = "/fixture/omega/runs.token";
const ENV = { OMEGA_RUNS_SERVER: SERVER, OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE } as const;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SCRIPT_A = "// fan out\nconst a = 1;\nreturn a;";
const SCRIPT_B = "// fan out\nconst a = 2;\nreturn a;";
const ID = "osa-abcdefghijklmnop";
const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const FIXED_NONCE = Buffer.alloc(32, 7).toString("base64url");

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  json: Record<string, any> | undefined;
  text: string;
}

/** A fake Studio for the four chat routes. `decision` is what a person decided on the server (undefined: pending). */
function fakeStudio() {
  const seen: Seen[] = [];
  const state: {
    down: boolean;
    status: "pending" | "resolved" | "withdrawn";
    registerStatus: number;
    resolution?: {
      decision: "approve" | "deny";
      reason?: string;
      actor: { display: string; id: string };
      surface: "console" | "terminal";
    };
    registered?: Record<string, any> | undefined;
    nonce?: string;
    waitAnswer?: (record: Record<string, any>) => Record<string, any> | undefined;
    decideAnswer?: (body: Record<string, any>) => { status: number; body: unknown } | undefined;
  } = { down: false, status: "pending", registerStatus: 201 };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const record = () => ({
    schema: "omega.approval/v1",
    id: ID,
    kind: "orchestration-script",
    source: "chat",
    status: state.status,
    subjectSha256: state.registered?.subjectSha256,
    allowed: ["approve", "deny"],
    ...(state.resolution === undefined ? {} : { resolution: state.resolution }),
  });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (state.down) throw new TypeError("fetch failed");
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    const text = typeof init?.body === "string" ? init.body : "";
    let parsed: Record<string, any> | undefined;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    seen.push({
      method,
      path: url.pathname,
      headers: new Headers(init?.headers),
      json: parsed,
      text,
    });
    const route = url.pathname.replace("/studio/v1/script-approvals", "");
    if (route === "" && method === "POST") {
      if (state.registerStatus !== 201)
        return json(state.registerStatus, { error: { code: "x", message: "no" } });
      state.registered = parsed;
      state.nonce = parsed?.sessionNonce;
      return json(201, { approval: record() });
    }
    if (route === `/${ID}/wait`) {
      const custom = state.waitAnswer?.(record());
      if (custom !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return json(200, custom);
      }
      if (state.status === "pending") await new Promise((resolve) => setTimeout(resolve, 20));
      return json(200, {
        approvalId: ID,
        sessionNonce: state.nonce,
        subjectSha256: state.registered?.subjectSha256,
        status: state.status,
        ...(state.resolution === undefined ? {} : { resolution: state.resolution }),
      });
    }
    if (route === `/${ID}/decide`) {
      const custom = state.decideAnswer?.(parsed ?? {});
      if (custom !== undefined) return json(custom.status, custom.body);
      state.status = "resolved";
      state.resolution = {
        decision: parsed?.decision,
        ...(parsed?.reason === undefined ? {} : { reason: parsed.reason }),
        actor: { display: "Alice Doe", id: "alice" },
        surface: "terminal",
      };
      return json(200, { approval: record() });
    }
    if (route === `/${ID}/withdraw`) {
      if (state.status === "pending") state.status = "withdrawn";
      return json(200, { approval: record() });
    }
    return json(404, { error: { code: "not_found", message: "no" } });
  };
  return { fetch, seen, state };
}

async function connect(studio = fakeStudio(), env: Record<string, string | undefined> = ENV) {
  const { createOrchestrationScriptRemoteApprovals } = await loadModule();
  const notices: string[] = [];
  const remote = createOrchestrationScriptRemoteApprovals({
    env,
    fetch: studio.fetch,
    notice: (line) => notices.push(line),
    now: () => NOW,
    readFile: async () => `${TOKEN}\n`,
    randomBytes: (size) => new Uint8Array(size).fill(7),
  });
  return { remote, studio, notices };
}
async function registered(script = SCRIPT_A, studio = fakeStudio()) {
  const c = await connect(studio);
  const approval = await c.remote!.register({ sessionId: "session-1", script, name: "fan-out.js" });
  expect(approval, "register").toBeDefined();
  return { ...c, approval: approval! };
}

describe("SBAP chat: the setting and the helpers", () => {
  it("createOrchestrationScriptRemoteApprovals returns null with the env pair unset, and reads and sends nothing", async () => {
    const studio = fakeStudio();
    const reads: string[] = [];
    const { createOrchestrationScriptRemoteApprovals } = await loadModule();
    const remote = createOrchestrationScriptRemoteApprovals({
      env: {},
      fetch: studio.fetch,
      notice: () => undefined,
      readFile: (file) => {
        reads.push(file);
        return TOKEN;
      },
    });
    expect(remote).toBeNull();
    expect(studio.seen).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("returns null when only one of the pair is set", async () => {
    const studio = fakeStudio();
    const { createOrchestrationScriptRemoteApprovals } = await loadModule();
    for (const env of [{ OMEGA_RUNS_SERVER: SERVER }, { OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE }]) {
      expect(
        createOrchestrationScriptRemoteApprovals({
          env,
          fetch: studio.fetch,
          notice: () => undefined,
          readFile: () => TOKEN,
        }),
      ).toBeNull();
    }
    expect(studio.seen).toEqual([]);
  });

  it("scriptApprovalTtlMs is OMEGA_TUI_APPROVAL_TIMEOUT_MS when a positive integer, else 600000", async () => {
    const { scriptApprovalTtlMs, SCRIPT_APPROVAL_DEFAULT_TTL_MS, SCRIPT_APPROVAL_TEXT_LIMIT } =
      await loadModule();
    expect(SCRIPT_APPROVAL_DEFAULT_TTL_MS).toBe(600_000);
    expect(SCRIPT_APPROVAL_TEXT_LIMIT).toBe(16384);
    expect(scriptApprovalTtlMs({})).toBe(600_000);
    expect(scriptApprovalTtlMs({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "45000" })).toBe(45_000);
    for (const bad of ["0", "-5", "1.5", "abc", ""])
      expect(scriptApprovalTtlMs({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: bad }), bad).toBe(600_000);
  });

  it("scriptApprovalSubject builds the card's head line, counts, the text and the name", async () => {
    const { scriptApprovalSubject } = await loadModule();
    const subject = scriptApprovalSubject(SCRIPT_A, "fan-out.js");
    expect(subject).toEqual({
      label: `Orchestration script · ${Buffer.byteLength(SCRIPT_A)} bytes · 3 lines`,
      bytes: Buffer.byteLength(SCRIPT_A),
      lines: 3,
      text: SCRIPT_A,
      name: "fan-out.js",
    });
    expect(scriptApprovalSubject("return 1;")).toEqual({
      label: "Orchestration script · 9 bytes · 1 line",
      bytes: 9,
      lines: 1,
      text: "return 1;",
    });
    expect(scriptApprovalSubject("return 1;")).not.toHaveProperty("name");
  });

  it("scriptApprovalSubject withholds a too-large script and an unmaskable one, with no text", async () => {
    const { scriptApprovalSubject } = await loadModule();
    const big = `// ${"x".repeat(16400)}\nreturn 1;`;
    const large = scriptApprovalSubject(big);
    expect(large).toMatchObject({
      textWithheld: "too_large",
      bytes: Buffer.byteLength(big),
      lines: 2,
    });
    expect(large).not.toHaveProperty("text");
    const secret = ["ghp", "_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
    const unmaskable = scriptApprovalSubject(`const token = "${secret}";\nreturn token;`);
    expect(unmaskable).toMatchObject({ textWithheld: "unmaskable", lines: 2 });
    expect(unmaskable).not.toHaveProperty("text");
    expect(JSON.stringify(unmaskable)).not.toContain(secret);
  });
});

describe("SBAP chat: register", () => {
  it("register sends the masked subject, the sha, the ttl and a session nonce, with the bearer token, and never env values", async () => {
    const studio = fakeStudio();
    const env = {
      ...ENV,
      OMEGA_SOME_API_KEY: "env-value-should-not-travel-12345",
      OMEGA_TUI_APPROVAL_TIMEOUT_MS: "90000",
    };
    const c = await connect(studio, env);
    const approval = await c.remote!.register({
      sessionId: "session-1",
      script: SCRIPT_A,
      name: "fan-out.js",
      threadId: "thread-9",
    });
    expect(approval).toMatchObject({ id: ID, subjectSha256: sha(SCRIPT_A) });
    expect(approval!.ttlMs).toBeGreaterThan(0);
    const post = studio.seen.find(
      (item) => item.method === "POST" && item.path === "/studio/v1/script-approvals",
    )!;
    expect(post.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(post.json).toMatchObject({
      sessionId: "session-1",
      sessionNonce: FIXED_NONCE,
      subjectSha256: sha(SCRIPT_A),
      threadId: "thread-9",
      subject: {
        label: `Orchestration script · ${Buffer.byteLength(SCRIPT_A)} bytes · 3 lines`,
        bytes: Buffer.byteLength(SCRIPT_A),
        lines: 3,
        text: SCRIPT_A,
        name: "fan-out.js",
      },
    });
    expect(post.json!.ttlMs).toBe(approval!.ttlMs);
    expect(post.json!.ttlMs).toBe(90_000);
    expect(post.text).not.toContain("env-value-should-not-travel-12345");
    expect(post.text).not.toContain(TOKEN);
  });

  it("a script with a known secret-looking value registers textWithheld unmaskable and carries no text and no secret", async () => {
    const secret = ["ghp", "_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"].join("");
    const script = `const token = "${secret}";\nreturn token;`;
    const { studio, approval } = await registered(script);
    expect(approval.subjectSha256).toBe(sha(script));
    const post = studio.seen.find(
      (item) => item.method === "POST" && item.path === "/studio/v1/script-approvals",
    )!;
    expect(post.json!.subject).toMatchObject({ textWithheld: "unmaskable" });
    expect(post.json!.subject).not.toHaveProperty("text");
    expect(post.text).not.toContain(secret);
    expect(post.json!.subjectSha256).toBe(sha(script));
  });

  it("register answers undefined when the server does not take it, and a rejected fetch never throws", async () => {
    const refusing = fakeStudio();
    refusing.state.registerStatus = 500;
    expect(
      await (await connect(refusing)).remote!.register({ sessionId: "s", script: SCRIPT_A }),
    ).toBeUndefined();
    const down = fakeStudio();
    down.state.down = true;
    expect(
      await (await connect(down)).remote!.register({ sessionId: "s", script: SCRIPT_A }),
    ).toBeUndefined();
  });

  it("close withdraws every pending approval of the session with reason chat_ended", async () => {
    const { remote, studio } = await registered();
    await remote!.close();
    const withdraw = studio.seen.find(
      (item) => item.path === `/studio/v1/script-approvals/${ID}/withdraw`,
    );
    expect(withdraw?.json).toEqual({ sessionNonce: FIXED_NONCE, reason: "chat_ended" });
    expect(studio.state.status).toBe("withdrawn");
  });
});

describe("SBAP chat: waiting, deciding and the binding (rule 9)", () => {
  it("waitForDecision long-polls /wait with the nonce, the sha and waitMs 25000, and resolves with the Console decision", async () => {
    const { approval, studio } = await registered();
    const ac = new AbortController();
    const waiting = approval.waitForDecision(sha(SCRIPT_A), ac.signal);
    await new Promise((resolve) => setTimeout(resolve, 40));
    studio.state.status = "resolved";
    studio.state.resolution = {
      decision: "approve",
      actor: { display: "Alice Doe", id: "alice" },
      surface: "console",
    };
    expect(await waiting).toEqual(
      expect.objectContaining({
        approvalId: ID,
        subjectSha256: sha(SCRIPT_A),
        decision: "approve",
        surface: "console",
        display: "Alice Doe",
      }),
    );
    const wait = studio.seen.find(
      (item) => item.path === `/studio/v1/script-approvals/${ID}/wait`,
    )!;
    expect(wait.json).toEqual({
      sessionNonce: FIXED_NONCE,
      subjectSha256: sha(SCRIPT_A),
      waitMs: 25_000,
    });
    expect(wait.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("rule (9): a /wait answer with a wrong nonce is ignored and the wait keeps going until the signal aborts", async () => {
    const { approval, studio } = await registered();
    studio.state.waitAnswer = () => ({
      approvalId: ID,
      sessionNonce: "not-the-nonce-this-chat-registered-0000000",
      subjectSha256: sha(SCRIPT_A),
      status: "resolved",
      resolution: {
        decision: "approve",
        actor: { display: "Mallory", id: "m" },
        surface: "console",
      },
    });
    const ac = new AbortController();
    const waiting = approval.waitForDecision(sha(SCRIPT_A), ac.signal);
    const early = await Promise.race([
      waiting.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 150)),
    ]);
    expect(early).toBe("pending");
    ac.abort();
    expect(await waiting).toBeUndefined();
  });

  it("rule (9): a /wait answer for another sha, or another approval id, is ignored", async () => {
    const { approval, studio } = await registered();
    for (const answer of [
      { approvalId: ID, sessionNonce: FIXED_NONCE, subjectSha256: sha(SCRIPT_B) },
      {
        approvalId: "osa-zzzzzzzzzzzzzzzz",
        sessionNonce: FIXED_NONCE,
        subjectSha256: sha(SCRIPT_A),
      },
    ]) {
      studio.state.waitAnswer = () => ({
        ...answer,
        status: "resolved",
        resolution: {
          decision: "approve",
          actor: { display: "Mallory", id: "m" },
          surface: "console",
        },
      });
      const ac = new AbortController();
      const waiting = approval.waitForDecision(sha(SCRIPT_A), ac.signal);
      const early = await Promise.race([
        waiting.then(() => "resolved"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 150)),
      ]);
      expect(early, JSON.stringify(answer)).toBe("pending");
      ac.abort();
      expect(await waiting).toBeUndefined();
    }
  });

  it("an expected sha that differs from the registered script is never accepted: the decision does not name the bytes about to run", async () => {
    const { approval, studio } = await registered(SCRIPT_A);
    studio.state.status = "resolved";
    studio.state.resolution = {
      decision: "approve",
      actor: { display: "Alice Doe", id: "alice" },
      surface: "console",
    };
    const ac = new AbortController();
    const waiting = approval.waitForDecision(sha(SCRIPT_B), ac.signal);
    const early = await Promise.race([
      waiting.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 150)),
    ]);
    expect(early).toBe("pending");
    ac.abort();
    expect(await waiting).toBeUndefined();
  });

  it("waitForDecision resolves undefined when the record is withdrawn", async () => {
    const { approval, studio } = await registered();
    studio.state.status = "withdrawn";
    expect(
      await approval.waitForDecision(sha(SCRIPT_A), new AbortController().signal),
    ).toBeUndefined();
  });

  it("waitForDecision resolves undefined after two failed requests in a row (disconnected)", async () => {
    const { approval, studio } = await registered();
    studio.state.down = true;
    expect(
      await approval.waitForDecision(sha(SCRIPT_A), new AbortController().signal),
    ).toBeUndefined();
  }, 30_000);

  it("decideFromTerminal posts the nonce, sha, decision and reason to /decide and answers the surface terminal", async () => {
    const { approval, studio } = await registered();
    const decision = await approval.decideFromTerminal("deny", "Denied in the terminal");
    expect(decision).toMatchObject({
      approvalId: ID,
      subjectSha256: sha(SCRIPT_A),
      decision: "deny",
      surface: "terminal",
      reason: "Denied in the terminal",
    });
    const post = studio.seen.find(
      (item) => item.path === `/studio/v1/script-approvals/${ID}/decide`,
    )!;
    expect(post.json).toEqual({
      sessionNonce: FIXED_NONCE,
      subjectSha256: sha(SCRIPT_A),
      decision: "deny",
      reason: "Denied in the terminal",
    });
  });

  it("decideFromTerminal returns the Console's decision when the Console won the CAS (409 already decided)", async () => {
    const { approval, studio } = await registered();
    const winner = {
      decision: "deny",
      reason: "Console says no",
      actor: { display: "Alice Doe", id: "alice" },
      surface: "console",
    };
    studio.state.status = "resolved";
    studio.state.resolution = winner as never;
    studio.state.decideAnswer = () => ({
      status: 409,
      body: {
        error: {
          code: "approval_already_decided",
          message: "decided",
          details: {
            refusal: { code: "APPROVAL_ALREADY_DECIDED" },
            ...winner,
            display: "Alice Doe",
            approval: { status: "resolved", resolution: winner },
          },
        },
      },
    });
    const decision = await approval.decideFromTerminal("approve");
    expect(decision).toMatchObject({ decision: "deny", surface: "console", display: "Alice Doe" });
  });

  it("decideFromTerminal answers { disconnected: true } when the server does not answer, and sends a best-effort withdraw that never throws", async () => {
    const { approval, studio } = await registered();
    studio.state.down = true;
    expect(await approval.decideFromTerminal("approve")).toEqual({ disconnected: true });
    await expect(approval.withdraw("disconnected")).resolves.toBeUndefined();
  });

  it("withdraw posts the nonce and the reason", async () => {
    const { approval, studio } = await registered();
    await approval.withdraw("cancelled");
    const post = studio.seen.find(
      (item) => item.path === `/studio/v1/script-approvals/${ID}/withdraw`,
    )!;
    expect(post.json).toEqual({ sessionNonce: FIXED_NONCE, reason: "cancelled" });
  });
});

type Decision = {
  approvalId: string;
  subjectSha256: string;
  decision: "approve" | "deny";
  surface: "console" | "terminal";
  display: string;
  reason?: string;
};
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const decision = (over: Partial<Decision> = {}, script = SCRIPT_A): Decision => ({
  approvalId: ID,
  subjectSha256: sha(script),
  decision: "approve",
  surface: "console",
  display: "Alice Doe",
  ...over,
});

/** A scripted approval: `serverWait` settles waitForDecision; decideFromTerminal answers `terminalAnswer`. */
function scripted(
  options: {
    terminalAnswer?: (d: "approve" | "deny", reason?: string) => Decision | { disconnected: true };
    ttlMs?: number;
  } = {},
) {
  const server = deferred<Decision | undefined>();
  const waits: Array<{ expected: string; signal: AbortSignal }> = [];
  const approval = {
    id: ID,
    ttlMs: options.ttlMs ?? 600_000,
    subjectSha256: sha(SCRIPT_A),
    waitForDecision: vi.fn((expected: string, signal: AbortSignal) => {
      waits.push({ expected, signal });
      signal.addEventListener("abort", () => server.resolve(undefined), { once: true });
      return server.promise;
    }),
    decideFromTerminal: vi.fn(async (d: "approve" | "deny", reason?: string) =>
      (
        options.terminalAnswer ??
        ((value, why) =>
          decision({
            decision: value,
            surface: "terminal",
            ...(why === undefined ? {} : { reason: why }),
          }))
      )(d, reason),
    ),
    withdraw: vi.fn(async () => undefined),
  };
  return { approval, server, waits };
}
/** A terminal card that ends only when aborted (interrupted) or when `answer` settles. */
function card() {
  const answer = deferred<{
    approved: boolean;
    cause?: "denied" | "interrupted" | "timed_out" | "no_interactive_channel";
  }>();
  let signal!: AbortSignal;
  const terminal = vi.fn((s: AbortSignal) => {
    signal = s;
    s.addEventListener("abort", () => answer.resolve({ approved: false, cause: "interrupted" }), {
      once: true,
    });
    return answer.promise;
  });
  return { terminal, answer, signalOf: () => signal };
}
async function race(options: {
  approval: ReturnType<typeof scripted>["approval"];
  terminal: ReturnType<typeof card>["terminal"];
  current?: () => string;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}) {
  const { raceOrchestrationScriptApproval } = await loadModule();
  const written: string[] = [];
  const promise = raceOrchestrationScriptApproval({
    approval: options.approval,
    currentScript: options.current ?? (() => SCRIPT_A),
    terminal: options.terminal,
    write: (line) => written.push(line),
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
  });
  return { promise, written };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("SBAP chat: the race between the terminal card and the server", () => {
  it("server first, approve: aborts the card, writes 'Decided in Console by <display>' and returns approved with surface console", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    s.server.resolve(decision());
    const outcome = await r.promise;
    expect(outcome).toMatchObject({ approved: true, surface: "console", display: "Alice Doe" });
    expect(c.signalOf().aborted).toBe(true);
    expect(r.written.join("\n")).toContain("Decided in Console by Alice Doe");
    expect(s.approval.decideFromTerminal).not.toHaveBeenCalled();
    expect(s.waits[0]!.expected).toBe(sha(SCRIPT_A));
  });

  it("server deny: not approved, the reason is the resolution reason, and the line reads 'Decided in Console by <display>: denied: <reason>'", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    s.server.resolve(decision({ decision: "deny", reason: "not this script" }));
    const outcome = await r.promise;
    expect(outcome).toMatchObject({
      approved: false,
      surface: "console",
      display: "Alice Doe",
      reason: "not this script",
    });
    expect(c.signalOf().aborted).toBe(true);
    expect(r.written.join("\n")).toContain(
      "Decided in Console by Alice Doe: denied: not this script",
    );
  });

  it("terminal first, approve: decideFromTerminal is used, the outcome is approved on the terminal, and a later Console decide loses", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    c.answer.resolve({ approved: true });
    const outcome = await r.promise;
    expect(s.approval.decideFromTerminal).toHaveBeenCalledWith("approve", undefined);
    expect(outcome).toMatchObject({ approved: true, surface: "terminal" });
    expect(s.waits[0]!.signal.aborted).toBe(true);
    s.server.resolve(decision({ decision: "deny", reason: "late" }));
    await tick();
    expect(await r.promise).toBe(outcome);
    expect(r.written.join("\n")).not.toContain("Decided in Console");
  });

  it("terminal first, deny: decideFromTerminal('deny', 'Denied in the terminal') and a not-approved outcome", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    c.answer.resolve({ approved: false, cause: "denied" });
    const outcome = await r.promise;
    expect(s.approval.decideFromTerminal).toHaveBeenCalledWith("deny", "Denied in the terminal");
    expect(outcome).toMatchObject({ approved: false, surface: "terminal" });
  });

  it("the Console won the CAS while the terminal answered: the Console decision is used and 'Decided in Console by <display>' is written", async () => {
    const s = scripted({
      terminalAnswer: () =>
        decision({ decision: "deny", reason: "Console stop", surface: "console" }),
    });
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    c.answer.resolve({ approved: true });
    const outcome = await r.promise;
    expect(outcome).toMatchObject({
      approved: false,
      surface: "console",
      display: "Alice Doe",
      reason: "Console stop",
    });
    expect(r.written.join("\n")).toContain("Decided in Console by Alice Doe");
  });

  it("disconnect on the terminal's decide: withdraw('disconnected') is sent and the terminal answer stands", async () => {
    const s = scripted({ terminalAnswer: () => ({ disconnected: true }) });
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    c.answer.resolve({ approved: true });
    const outcome = await r.promise;
    expect(s.approval.withdraw).toHaveBeenCalledWith("disconnected");
    expect(outcome).toMatchObject({ approved: true, surface: "terminal" });
    expect(outcome.display).toBeUndefined();
  });

  it("disconnect while waiting (the wait ends with no decision): the terminal card keeps working alone and the record is withdrawn as disconnected", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    s.server.resolve(undefined);
    await tick();
    expect(c.signalOf().aborted).toBe(false);
    expect(s.approval.withdraw).toHaveBeenCalledWith("disconnected");
    c.answer.resolve({ approved: true });
    expect(await r.promise).toMatchObject({ approved: true, surface: "terminal" });
  });

  it("TTL: the card is aborted, the record withdrawn, and the outcome is { approved: false, cause: 'timed_out' }", async () => {
    const s = scripted({ ttlMs: 4242 });
    const c = card();
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const r = await race({
      approval: s.approval,
      terminal: c.terminal,
      setTimer: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return {
          cancel: () => {
            t.cancelled = true;
          },
        };
      },
    });
    await tick();
    const ttl = timers.find((timer) => timer.ms === 4242);
    expect(ttl, "a timer for the approval's ttlMs").toBeDefined();
    ttl!.fn();
    const outcome = await r.promise;
    expect(outcome).toMatchObject({ approved: false, cause: "timed_out" });
    expect(c.signalOf().aborted).toBe(true);
    expect(s.approval.withdraw).toHaveBeenCalled();
  });

  it("replay: a decision on version A while currentScript() returns B is not approved ('script changed after the approval')", async () => {
    const s = scripted();
    const c = card();
    let script = SCRIPT_A;
    const r = await race({ approval: s.approval, terminal: c.terminal, current: () => script });
    await tick();
    script = SCRIPT_B;
    s.server.resolve(decision({ subjectSha256: sha(SCRIPT_A) }));
    const outcome = await r.promise;
    expect(outcome.approved).toBe(false);
    expect(outcome.reason).toBe("script changed after the approval");
  });

  it("replay on the terminal path: an approval decided on version A is refused when the bytes about to run are B", async () => {
    const s = scripted({
      terminalAnswer: (d) =>
        decision({ decision: d, surface: "terminal", subjectSha256: sha(SCRIPT_A) }),
    });
    const c = card();
    let script = SCRIPT_A;
    const r = await race({ approval: s.approval, terminal: c.terminal, current: () => script });
    await tick();
    script = SCRIPT_B;
    c.answer.resolve({ approved: true });
    const outcome = await r.promise;
    expect(outcome.approved).toBe(false);
    expect(outcome.reason).toBe("script changed after the approval");
  });

  it("the wait is bound to the sha of the bytes about to run at the time the race starts", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal, current: () => SCRIPT_B });
    await tick();
    expect(s.waits[0]!.expected).toBe(sha(SCRIPT_B));
    c.answer.resolve({ approved: false, cause: "interrupted" });
    await r.promise;
  });

  it("an interrupted card with no server decision is a not-approved outcome and withdraws the record", async () => {
    const s = scripted();
    const c = card();
    const r = await race({ approval: s.approval, terminal: c.terminal });
    await tick();
    c.answer.resolve({ approved: false, cause: "interrupted" });
    const outcome = await r.promise;
    expect(outcome).toMatchObject({ approved: false });
    expect(s.approval.withdraw).toHaveBeenCalled();
  });
});
