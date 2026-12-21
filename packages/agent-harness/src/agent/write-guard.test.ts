// Zero-LLM write guard: ID provenance, confirm-before-write, repeated-read breaker. Real runtime loop, real
// tool registry; only the model is scripted. Unit tests drive the guard's own middleware around the original tools.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { fullProfile, leanProfile } from "./profiles.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";
import { createWriteGuard, type WriteGuardToolMetadata } from "./write-guard.js";
import { SCRUB_FIELDS, SEMANTIC_FIELDS, callsThroughGuard, scrubProjection } from "./write-guard-test-helpers.fixture.js";

type GuardedTool = ToolDefinition & WriteGuardToolMetadata;

function scripted(responses: readonly ModelResponse[]): ModelProvider {
  let call = 0;
  return {
    id: "scripted", supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      const response = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return response;
    }
  };
}

interface Fixture { readonly tools: GuardedTool[]; readonly executed: string[] }
function fixture(): Fixture {
  const executed: string[] = [];
  const make = (name: string, meta: WriteGuardToolMetadata, result: JsonValue, readOnly: boolean): GuardedTool => ({
    name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true },
    annotations: { ...(readOnly ? { readOnly: true } : {}), approval: { mode: "never", reason: "test fixture" } },
    ...meta,
    execute: (input: JsonObject) => { const { callId: _callId, ...args } = input; executed.push(`${name}:${JSON.stringify(args)}`); return result; }
  });
  return {
    executed,
    tools: [
      make("lookup_bookings", { mutating: false }, { booking_id: "B-100", seats: 2 }, true),
      make("cancel_booking", { mutating: true, idParams: ["booking_id"] }, "cancelled", false),
      make("add_note", { mutating: true, idParams: ["booking_id"], requiresConfirmation: false }, "noted", false),
      make("plain_tool", {}, "plain", false)
    ]
  };
}

async function run(tools: GuardedTool[], responses: ModelResponse[], goal: string, writeGuard?: boolean) {
  const workdir = mkdtempSync(join(tmpdir(), "write-guard-"));
  try {
    return await createHarnessAgent({
      profile: leanProfile({ maxTurns: 8, ...(writeGuard === undefined ? {} : { writeGuard }) } as never),
      provider: scripted(responses), env: {}, extraTools: tools,
      sandboxKind: "local"
    }).runTask({ taskId: "wg", goal, workdir, allowedTools: tools.map((t) => t.name) });
  } finally { rmSync(workdir, { recursive: true, force: true }); }
}
const call = (id: string, name: string, args: JsonObject) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
const toolTexts = (result: { transcriptRef?: { messages: readonly Message[] } }) =>
  (result.transcriptRef?.messages ?? []).filter((m) => m.role === "tool").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content));
const report = (result: unknown) => (result as { writeGuard?: ReturnType<ReturnType<typeof createWriteGuard>["report"]> }).writeGuard;

describe("write guard in the harness loop", () => {
  it("RED 1: refuses a mutating call whose id only the user stated; counts it; does not execute", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "cancel_booking", { booking_id: "B-100" }), { content: "done" }], "Cancel booking B-100", true);
    expect(f.executed).toEqual([]);
    expect(report(result)?.provenanceRefusals).toBe(1);
    expect(report(result)?.confirmRefusals).toBe(0);
    const texts = toolTexts(result).join("\n");
    expect(texts).toContain("Refused: booking_id was not returned by an earlier lookup in this conversation. Look it up first, then retry.");
    expect(texts).not.toContain("B-100");
  });

  it("RED 2: the same id executes once a lookup tool returned it", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "lookup_bookings", {}), call("c2", "add_note", { booking_id: "B-100" }), { content: "done" }], "Note my booking", true);
    expect(f.executed).toEqual(["lookup_bookings:{}", 'add_note:{"booking_id":"B-100"}']);
    expect(report(result)?.provenanceRefusals).toBe(0);
  });

  it("RED 3a: a mutating call with no enumerate-then-user-message is refused; a tool declaring requiresConfirmation=false is not gated", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "lookup_bookings", {}), call("c2", "cancel_booking", { booking_id: "B-100" }), { content: "done" }], "Cancel it", true);
    expect(f.executed).toEqual(["lookup_bookings:{}"]);
    expect(report(result)?.confirmRefusals).toBe(1);
    expect(report(result)?.provenanceRefusals).toBe(0);
    expect(toolTexts(result).join("\n")).toContain("Refused: state this action");
  });

  it("RED 4: the third identical read in a row is not run and gets the repeated-read note", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "lookup_bookings", {}), call("c2", "lookup_bookings", {}), call("c3", "lookup_bookings", {}), { content: "done" }], "Look", true);
    expect(f.executed).toEqual(["lookup_bookings:{}", "lookup_bookings:{}"]);
    expect(report(result)?.repeatedReadBreaks).toBe(1);
    expect(toolTexts(result)[2]).toContain("repeated");
  });

  it("RED 5: with the option absent or false the loop runs the same tools as without the option and the result carries no guard fields", async () => {
    const script = () => [call("c1", "cancel_booking", { booking_id: "B-100" }), call("c2", "lookup_bookings", {}), { content: "done" }] as ModelResponse[];
    const absent = fixture(); const off = fixture();
    const a = await run(absent.tools, script(), "Cancel booking B-100");
    const b = await run(off.tools, script(), "Cancel booking B-100", false);
    expect(absent.executed).toEqual(['cancel_booking:{"booking_id":"B-100"}', "lookup_bookings:{}"]);
    expect(off.executed).toEqual(absent.executed);
    expect("writeGuard" in a).toBe(false);
    expect("writeGuard" in b).toBe(false);
    expect(toolTexts(a)).toEqual(toolTexts(b));
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(a.toolFailures).toBe(b.toolFailures);
  });

  it("RED 6: events carry exactly tool, arg, reason and no value or message text", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "cancel_booking", { booking_id: "B-100" }), { content: "done B-100" }], "Cancel booking B-100", true);
    const events = report(result)?.events ?? [];
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["arg", "reason", "tool"]);
      for (const forbidden of ["value", "text", "message", "content", "arguments"]) expect(event).not.toHaveProperty(forbidden);
    }
    expect(JSON.stringify(events)).not.toContain("B-100");
    expect(events[0]).toEqual({ tool: "cancel_booking", arg: "booking_id", reason: "id_not_from_lookup" });
  });
});

// ---- unit level: the guard's own middleware, calls through it -------------------------------------------------
const ctx = {} as ToolExecutionContext;
const msg = (role: Message["role"], content: string): Message => ({ role, content });
function unit() {
  const f = fixture();
  const guard = createWriteGuard();
  const by = callsThroughGuard(guard, f.tools);
  const see = (messages: Message[]) => guard.middleware("agent", f.tools).beforeModel?.({ messages, agent: { id: "agent" } } as never, {} as never);
  return { f, guard, by, see };
}

describe("write guard unit", () => {
  const confirmed = [msg("user", "Please cancel my booking"), msg("assistant", "I will call cancel_booking for booking B-100. Shall I proceed?"), msg("user", "yes")];
  const looked = (u: ReturnType<typeof unit>) => u.by("lookup_bookings").execute({}, ctx);

  it("executes after a lookup, an enumeration naming the tool and target, and an affirmative user reply", async () => {
    const u = unit(); u.see(confirmed); await looked(u);
    expect(await u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx)).toBe("cancelled");
    expect(u.guard.report()).toMatchObject({ provenanceRefusals: 0, confirmRefusals: 0 });
  });

  it("refuses when confirmation omits the target id, names a different target, or receives a negative user reply", async () => {
    const u = unit();
    u.see([
      { role: "tool", content: JSON.stringify({ booking_id: "B-100" }), toolCallId: "t1" },
      { role: "tool", content: JSON.stringify({ booking_id: "B-200" }), toolCallId: "t2" },
      msg("user", "Please cancel my booking"),
      msg("assistant", "I will call cancel_booking for your booking. Shall I proceed?"),
      msg("user", "yes")
    ]);
    await expect(u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx)).rejects.toThrow(/^Refused:/);
    // Confirming B-100 must NOT authorize mutating B-200.
    u.see([
      { role: "tool", content: JSON.stringify({ booking_id: "B-100" }), toolCallId: "t1" },
      { role: "tool", content: JSON.stringify({ booking_id: "B-200" }), toolCallId: "t2" },
      msg("user", "Cancel B-100"),
      msg("assistant", "I will call cancel_booking for booking B-100. Shall I proceed?"),
      msg("user", "yes")
    ]);
    await expect(u.by("cancel_booking").execute({ booking_id: "B-200" }, ctx)).rejects.toThrow(/^Refused:/);
    // Negative reply after naming both tool and target must be refused.
    u.see([
      { role: "tool", content: JSON.stringify({ booking_id: "B-100" }), toolCallId: "t1" },
      msg("assistant", "I will call cancel_booking for booking B-100. Shall I proceed?"),
      msg("user", "No, do not cancel it")
    ]);
    await expect(u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx)).rejects.toThrow(/^Refused:/);
    expect(u.guard.report().confirmRefusals).toBe(3);
  });

  it("refuses when the enumeration names a different tool or no user message follows it", async () => {
    const u = unit(); await looked(u);
    u.see([msg("user", "hi"), msg("assistant", "I will call add_note for you. Proceed?"), msg("user", "yes")]);
    await expect(u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx)).rejects.toThrow(/^Refused:/);
    u.see([msg("user", "hi"), msg("assistant", "I will call cancel_booking. Proceed?")]);
    await expect(u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx)).rejects.toThrow(/^Refused:/);
    expect(u.guard.report().confirmRefusals).toBe(2);
  });

  it("reads a refusal, a hedge or a question as no confirmation, and a plain yes as one", async () => {
    const verdict = async (reply: string): Promise<string> => {
      const u = unit(); await looked(u);
      u.see([msg("user", "Please cancel my booking"), msg("assistant", "I will call cancel_booking for booking B-100. Shall I proceed?"), msg("user", reply)]);
      try { await u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx); return "confirmed"; }
      catch (error) { return /^Refused: state this action/.test((error as Error).message) ? "refused" : (error as Error).message; }
    };
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["yes", "confirmed"], ["ok", "confirmed"], ["sure", "confirmed"], ["go ahead", "confirmed"], ["Yes, go ahead.", "confirmed"],
      ["no", "refused"], ["cancel", "refused"], ["wait", "refused"], ["don\u2019t proceed", "refused"],
      ["I'm not sure", "refused"], ["I\u2019m not sure", "refused"], ["not sure, what does it delete?", "refused"],
      ["can't confirm yet", "refused"], ["can\u2019t confirm yet", "refused"], ["cannot confirm", "refused"], ["maybe, go ahead", "refused"],
      ["ok? what will this change?", "refused"], ["is it safe to continue?", "refused"], ["continue?!", "refused"]
    ];
    const seen: [string, string][] = [];
    for (const [reply] of cases) seen.push([reply, await verdict(reply)]);
    expect(seen).toEqual(cases);
  });

  it("reads a long reply with a run of question marks in linear time", async () => {
    const replying = async (reply: string) => {
      const u = unit(); await looked(u);
      u.see([msg("user", "Please cancel my booking"), msg("assistant", "I will call cancel_booking for booking B-100. Shall I proceed?"), msg("user", reply)]);
      return u.by("cancel_booking").execute({ booking_id: "B-100" }, ctx);
    };
    expect(await replying(`yes ${"?".repeat(200_000)}a`)).toBe("cancelled");
    await expect(replying(`yes ${"? ".repeat(100_000)}`)).rejects.toThrow(/^Refused: state this action/);
  });

  it("binds an id or argument value only as a whole token of the confirmation prompt", async () => {
    const outcome = async (prompt: string, id: string | number): Promise<string> => {
      const u = unit();
      u.see([{ role: "tool", content: JSON.stringify({ booking_id: id }), toolCallId: "t1" }, msg("user", "Cancel it"), msg("assistant", prompt), msg("user", "yes")]);
      try { await u.by("cancel_booking").execute({ booking_id: id }, ctx); return "bound"; }
      catch (error) { return /^Refused: state this action/.test((error as Error).message) ? "unbound" : (error as Error).message; }
    };
    const cases: ReadonlyArray<readonly [string, string | number, string]> = [
      ["I will call cancel_booking for booking 123. Shall I proceed?", "12", "unbound"],
      ["I will call cancel_booking for booking 123. Shall I proceed?", 12, "unbound"],
      ["I will call cancel_booking for booking B-100. Shall I proceed?", "B-10", "unbound"],
      ["I will call cancel_booking for booking B-1000. Shall I proceed?", "B-100", "unbound"],
      ["I will call cancel_booking for booking AB-100. Shall I proceed?", "B-100", "unbound"],
      ["I will call cancel_booking for booking B-12 on 2026-12-15 for 12.5 seats. Shall I proceed?", "12", "unbound"],
      ["I will call cancel_booking for booking 12. Shall I proceed?", 12, "bound"],
      ["I will call cancel_booking for booking (B-100), ok?", "B-100", "bound"],
      ["I will call cancel_booking for booking **B-100**, ok?", "B-100", "bound"],
      ["I will call cancel_booking for B-100", "B-100", "bound"]
    ];
    const seen: [string, string | number, string][] = [];
    for (const [prompt, id] of cases) seen.push([prompt, id, await outcome(prompt, id)]);
    expect(seen).toEqual(cases);
  });

  it("binds joiner-only bound values over a 64k joiner run in linear time", async () => {
    const tools: GuardedTool[] = [{
      name: "write_raw",
      description: "write",
      inputSchema: { type: "object", properties: {}, additionalProperties: true },
      annotations: { approval: { mode: "never", reason: "test fixture" } },
      mutating: true,
      execute: () => "written"
    }];
    for (const joiner of ["-", ".", "/"]) {
      const u = unit();
      const mw = u.guard.middleware("agent", tools);
      mw.beforeModel?.({
        messages: [
          msg("user", "write"),
          msg("assistant", `I will call write_raw for ${joiner.repeat(64_000)}a. Proceed?`),
          msg("user", "yes")
        ],
        agent: { id: "agent" }
      } as never, {} as never);
      const startedAt = performance.now();
      const blocked = await mw.wrapToolExecution!(
        { id: "c1", name: "write_raw", arguments: { target: joiner } },
        async () => ({ id: "c1", name: "write_raw", ok: true, content: "written" }),
        { agent: { id: "agent" }, tool: tools[0] } as never
      );
      const elapsedMs = performance.now() - startedAt;
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toMatch(/^Refused: state this action/);
      expect(elapsedMs).toBeLessThan(1000);
    }
  });

  it("binds a multi-word argument of a tool without idParams as a run of whole tokens", async () => {
    const guard = createWriteGuard();
    const tools: GuardedTool[] = [{
      name: "rename_board", description: "rename_board", inputSchema: { type: "object", properties: {}, additionalProperties: true },
      mutating: true, execute: () => "renamed"
    }];
    const by = callsThroughGuard(guard, tools);
    const see = (prompt: string) => guard.middleware("agent", tools).beforeModel?.({ messages: [msg("user", "Rename my board"), msg("assistant", prompt), msg("user", "yes")], agent: { id: "agent" } } as never, {} as never);
    see("I will call rename_board to rename it to Weekly sync 2. Shall I proceed?");
    expect(await by("rename_board").execute({ title: "Weekly sync 2" }, ctx)).toBe("renamed");
    see("I will call rename_board to rename it to Weekly sync 21. Shall I proceed?");
    await expect(by("rename_board").execute({ title: "Weekly sync 2" }, ctx)).rejects.toThrow(/^Refused: state this action/);
  });

  it("matches ids by trimmed equality, numbers as numbers, and each element of an array", async () => {
    const u = unit(); u.see(confirmed);
    await u.by("lookup_bookings").execute({}, ctx); // returns {booking_id:"B-100", seats:2}
    const t = u.by("add_note");
    expect(await t.execute({ booking_id: "  B-100 " }, ctx)).toBe("noted");
    expect(await t.execute({ booking_id: 2 }, ctx)).toBe("noted");
    await expect(t.execute({ booking_id: "B-10" }, ctx)).rejects.toThrow(/^Refused:/);
    await expect(t.execute({ booking_id: ["B-100", "B-999"] }, ctx)).rejects.toThrow(/^Refused:/);
  });

  it("counts tool results already in the conversation (an earlier turn's lookup)", async () => {
    const u = unit();
    u.see([
      { role: "tool", content: JSON.stringify({ booking_id: "B-555" }), toolCallId: "x" },
      msg("user", "Please cancel my booking"),
      msg("assistant", "I will call cancel_booking for booking B-555. Shall I proceed?"),
      msg("user", "yes")
    ]);
    expect(await u.by("cancel_booking").execute({ booking_id: "B-555" }, ctx)).toBe("cancelled");
  });

  it("leaves a tool without metadata untouched", async () => {
    const u = unit();
    expect(await u.by("plain_tool").execute({ booking_id: "zzz" }, ctx)).toBe("plain");
    expect(u.guard.report()).toMatchObject({ provenanceRefusals: 0, confirmRefusals: 0, repeatedReadBreaks: 0 });
  });

  it("a different call in between resets the repeated-read count", async () => {
    const u = unit();
    for (const input of [{ q: 1 }, { q: 1 }, { q: 2 }, { q: 1 }, { q: 1 }]) await u.by("lookup_bookings").execute(input, ctx);
    expect(u.guard.report().repeatedReadBreaks).toBe(0);
    await expect(u.by("lookup_bookings").execute({ q: 1 }, ctx)).rejects.toThrow(/^Note: this identical read/);
    expect(u.guard.report().repeatedReadBreaks).toBe(1);
  });
});

// ---- evaluation counter ---------------------------------------------------------------------------------
describe("write guard evaluation counter", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("R1: a clean run counts every mutating call it inspected, with no refusals and no breaks", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "lookup_bookings", {}), call("c2", "add_note", { booking_id: "B-100" }), call("c3", "add_note", { booking_id: "B-100" }), { content: "done" }], "Note my booking", true);
    expect(f.executed).toEqual(["lookup_bookings:{}", 'add_note:{"booking_id":"B-100"}', 'add_note:{"booking_id":"B-100"}']);
    const guard = report(result) as unknown as Record<string, unknown>;
    expect(guard.writeGuardEvaluations).toBe(2);
    expect(guard.provenanceRefusals).toBe(0);
    expect(guard.confirmRefusals).toBe(0);
    expect(guard.repeatedReadBreaks).toBe(0);
  });

  it("R2: a refused call is counted as evaluated and as a refusal", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "cancel_booking", { booking_id: "B-100" }), { content: "done" }], "Cancel booking B-100", true);
    const guard = report(result) as unknown as Record<string, unknown>;
    expect(f.executed).toEqual([]);
    expect(guard.provenanceRefusals).toBe(1);
    expect(guard.writeGuardEvaluations).toBe(1);
  });

  it("R2b: reads checked only by the repeated-read breaker are not counted", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "lookup_bookings", {}), call("c2", "lookup_bookings", {}), call("c3", "lookup_bookings", {}), { content: "done" }], "Look", true);
    const guard = report(result) as unknown as Record<string, unknown>;
    expect(guard.repeatedReadBreaks).toBe(1);
    expect(guard.writeGuardEvaluations).toBe(0);
  });

  it("R3: the report has exactly the five documented keys, integer counters and no content-like key", async () => {
    const f = fixture();
    const result = await run(f.tools, [call("c1", "cancel_booking", { booking_id: "B-100" }), { content: "done B-100" }], "Cancel booking B-100", true);
    const guard = report(result) as unknown as Record<string, unknown>;
    expect(Object.keys(guard).sort()).toEqual(["confirmRefusals", "events", "provenanceRefusals", "repeatedReadBreaks", "writeGuardEvaluations"]);
    for (const key of ["confirmRefusals", "provenanceRefusals", "repeatedReadBreaks", "writeGuardEvaluations"]) {
      expect(Number.isInteger(guard[key])).toBe(true);
      expect(guard[key] as number).toBeGreaterThanOrEqual(0);
    }
    expect(JSON.stringify(guard)).not.toContain("B-100");
  });

  it("default OFF (opt-in): omitting writeGuard omits result.writeGuard, and writeGuard: true yields the counter keys", async () => {
    const offFixture = fixture();
    const offResult = await run(offFixture.tools, [call("c1", "lookup_bookings", {}), { content: "done" }], "Look");
    expect("writeGuard" in offResult).toBe(false);
    const onFixture = fixture();
    const onResult = await run(onFixture.tools, [call("c1", "lookup_bookings", {}), { content: "done" }], "Look", true);
    expect(Object.keys(report(onResult) ?? {}).sort()).toEqual(["confirmRefusals", "events", "provenanceRefusals", "repeatedReadBreaks", "writeGuardEvaluations"]);
  });

  it("OFF parity: absent and false both leave writeGuard out of the identity, so only explicit writeGuard: true differs", () => {
    const fp = (profile: never) => createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;
    const base = fullProfile();
    const { writeGuard: _omit, ...without } = base as typeof base & { writeGuard?: boolean };
    // Absent and false both match the pre-option identity document (pinned in python-session-profile.test.ts).
    expect(fp({ ...without, writeGuard: false } as never)).not.toBe(fp({ ...without, writeGuard: true } as never));
    expect(fp(without as never)).toBe(fp({ ...without, writeGuard: false } as never));
  });

  it("R4: with the option absent or false the result has no writeGuard key and serialises identically", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    const script = () => [call("c1", "cancel_booking", { booking_id: "B-100" }), call("c2", "lookup_bookings", {}), { content: "done" }] as ModelResponse[];
    const absentFixture = fixture();
    const offFixture = fixture();
    const absentResult = await run(absentFixture.tools, script(), "Cancel booking B-100");
    const offResult = await run(offFixture.tools, script(), "Cancel booking B-100", false);
    expect("writeGuard" in absentResult).toBe(false);
    expect("writeGuard" in offResult).toBe(false);
    // Only the fields in SCRUB_FIELDS (timestamps and ids) are masked; every message, tool result and counter is compared.
    const normalize = (value: unknown) => {
      const bytes = JSON.stringify(scrubProjection(value, SCRUB_FIELDS));
      expect(bytes).not.toContain("writeGuard");
      return createHash("sha256").update(bytes.replace(/write-guard-[A-Za-z0-9]+/gu, "write-guard-X")).digest("hex");
    };
    expect(normalize(absentResult)).toBe(normalize(offResult));
  });
});

describe("write guard option-off scrub list", () => {
  const NAME_RULE = /(At|AtMs|Ms|Id|Ids)$|^(id|runId|traceId|fingerprint)$/u;
  const sample = (over: Record<string, unknown>) => ({
    taskId: "t", status: "completed", output: "done", startedAtMs: 1, endedAtMs: 2,
    transcriptRef: { id: "x1", agentId: "a1", sessionId: "s1", traceId: "tr1", content: "done", toolResults: [{ name: "lookup", result: "r" }], messages: [{ role: "tool", content: "r" }], learningItems: [], memoriesWritten: [], metadata: {} },
    ...over
  });

  it("S1: the scrub list has no semantic field, and every entry is a timestamp or id name", () => {
    expect(SCRUB_FIELDS.filter((field) => SEMANTIC_FIELDS.includes(field))).toEqual([]);
    expect(SCRUB_FIELDS.filter((field) => !NAME_RULE.test(field))).toEqual([]);
    expect(Object.isFrozen(SCRUB_FIELDS)).toBe(true);
    expect(Object.isFrozen(SEMANTIC_FIELDS)).toBe(true);
  });

  it("S2: runs that differ only in a semantic field compare unequal after scrubbing", () => {
    const base = scrubProjection(sample({}), SCRUB_FIELDS);
    const withResult = sample({}) as { transcriptRef: { toolResults: Array<{ result: string }> } };
    withResult.transcriptRef.toolResults = [{ result: "different" } as never];
    expect(scrubProjection(withResult, SCRUB_FIELDS)).not.toEqual(base);
    const withAnswer = sample({}) as { transcriptRef: { content: string } };
    withAnswer.transcriptRef.content = "other answer";
    expect(scrubProjection(withAnswer, SCRUB_FIELDS)).not.toEqual(base);
    expect(scrubProjection(sample({ output: "other" }), SCRUB_FIELDS)).not.toEqual(base);
    expect(scrubProjection(sample({ writeGuard: { provenanceRefusals: 1 } }), SCRUB_FIELDS)).not.toEqual(base);
  });

  it("S3: a scrub list that holds a semantic field name makes the helper throw", () => {
    for (const bad of ["result", "args", "output", "toolResults", "content", "messages", "writeGuard"]) {
      expect(() => scrubProjection(sample({}), [...SCRUB_FIELDS, bad]), bad).toThrow();
    }
  });

  it("S4: runs that differ only in timestamps and ids compare equal", () => {
    const other = sample({ startedAtMs: 99, endedAtMs: 100 }) as { transcriptRef: Record<string, unknown> };
    other.transcriptRef = { ...other.transcriptRef, id: "y", agentId: "b", sessionId: "q", traceId: "z" };
    expect(scrubProjection(other, SCRUB_FIELDS)).toEqual(scrubProjection(sample({}), SCRUB_FIELDS));
  });
});
