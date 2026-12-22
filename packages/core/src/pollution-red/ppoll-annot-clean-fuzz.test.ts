/**
 * PPOLL-ANNOT, clean prototype: the changed reads return what they returned before. Seeded (mulberry32) inputs drive the
 * runtime's repeat guard and offer filter, its tool concurrency, the journal's media bypass, the spend-budget metadata
 * check, the adversarial verifier's tool facts, the tool traces and the MCP tool server's published hints. Every
 * outcome, refusals and their messages included, is hashed into one SHA-256 per family. The digests were printed by this
 * file at 706c56c75 (P-POLL B2's verify repair), before the fix, and are pinned here: a change of behaviour on a clean
 * Object.prototype changes a digest. Minted ids and journal step ids are replaced by placeholders.
 *
 * Each tool's annotations (and their metadata) are held one of six ways: own fields, a class's getters, an
 * `Object.create` base, a `get`-trap Proxy, a forwarding Proxy, or an object built in a `vm` context. The new reads
 * (tool-annotation-reads.ts) honour all six: on a clean prototype each reads as `value[key]`.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "../adversarial-verify.js";
import { InMemoryOmegaDurableTaskJournalStore } from "../durable-task-journal-store.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY, OMEGA_TOOL_EXECUTION_ORDER_SERIAL, OmegaRuntime } from "../runtime.js";
import { RuntimeToolJournalSequencer } from "../runtime-tool-journal.js";
import { runtimeToolJournalIdempotencyKey, runtimeToolJournalTenancy } from "../runtime-tool-journal-tenancy.js";
import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY, OMEGA_SPEND_LEDGER_ID_METADATA_KEY, estimateHardRequestInputTokens } from "../spend-budget.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition } from "../types.js";

// A tool result's metadata carries `durationMs` from Date.now(): one frozen instant keeps the digests off the wall clock.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-24T00:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

/** The digests printed at 706c56c75 (before the fix). */
// Ruling 713 / accepted DECLARED-c 4ac88388a3: only tool-name diagnostics changed.
// Same-VM j-20261028t1010-d277b9: 7/160, 1/40, 10/40 lines; individual subject-hunk
// revert returns exactly those 18 lines to B3, with every other byte unchanged.
// Per-line ledger: pollution-core-r4/audit-2/annotation-lines.jsonl. No normalization.
const DIGESTS: Record<string, string> = {
  // Re-pinned at the port (lead ruling 192, PPOLL-DECLARED): the close-out's own changes (repeatAndConcurrency,
  // tracesAndHints, recorded by PPOLL-ANNOT-b) and the rule-R refusals of get-trap-only holders.
  // Re-recorded at port round 4b: the dump equals, line for line (160), the one at the P-POLL B2 close-out merge
  // (scratch/ppoll-annot/fuzz-cbase2), whose own change PPOLL-ANNOT-b.md records. Before: 75220b50.
  // Re-pinned for known issue 12 (repeatPolicy on a readOnly tool no longer needs idempotent): 12 of 160 lines differ, each
  // for a reader that declares repeatPolicy and readOnly without idempotent: its exact repeat is now answered with the repeat
  // receipt (or, once every callable tool is used up, the finalization turn), so its events shrink. Before: 2a5a594c.
  // Re-pinned after runtime.tool_guidance was added to the repeat-guard path on identical repeats. Before: afc08e4a.
  repeatAndConcurrency: "efff52618cc891da99137b65d2bcf5f4645a3b5f4f1f129c913c9c71aeddbcf8",
  mediaBypass: "d73f2df497fce60d1ea978b08dd6a630c62b66edff8204af5a9b4097466c9168",
  metadataAndVerifier: "ab5e5e7f5b65b101fd2008e0d698daca6e864db0fb684fb637c43b41f830be5d",
  // Re-recorded at port round 4b: 8 of 40 lines differ from the 706c56c75 dump, each by exactly one more
  // tool.approval.requested, for a tool whose annotations are a get-trap Proxy declaring approval "always" or destructive:
  // the B2 close-out's declaredField reads through the trap (its own change, PPOLL-ANNOT-b.md:334). Before: 384e996d.
  // Re-pinned at train12-next b4ce5f41: tool.started now carries `toolDescription` (the tool's own description, for
  // gen_ai.tool.description) and, for a tool that declares no annotations, its own empty `annotations: {}`. With both
  // fields removed again, every digest here equals its pin. Before: bdd48b69.
  tracesAndHints: "9691119ff235b3cfd661819aeb39c460262e5d664b5456a46d342466d3c8aac0"
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T,>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const MINTED = /\b(session|run|trace|approval|mcp_call|mcp_session|ctxrec|memory|mem)_[A-Za-z0-9-]+/gu;
const normalize = (value: unknown): string => JSON.stringify(value ?? null).replace(MINTED, "$1_<minted>").replace(/tool-[0-9a-f]{64}-\d+/gu, "tool-<step>");
function check(family: string, lines: readonly string[]): void {
  const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
  if (process.env.PPA_DUMP !== undefined) writeFileSync(`${process.env.PPA_DUMP}/${family}.jsonl`, `${lines.join("\n")}\n`);
  if (DIGESTS[family] === "RECORD") console.log(`DIGEST ${family} ${digest} (${lines.length} lines)`);
  else expect(digest, `${family} (${lines.length} lines)`).toBe(DIGESTS[family]);
}

const HOLDINGS = ["own", "own", "class", "base", "trap", "forward", "vm"] as const;
type Holding = (typeof HOLDINGS)[number];
/** `fields` held one of six ways. A `vm` object is built from JSON in a fresh context (functions are not JSON). */
function hold(how: Holding, fields: Record<string, unknown>): object {
  switch (how) {
    case "own":
      return { ...fields };
    case "base":
      return Object.create({ ...fields }) as object;
    case "class": {
      const proto = {};
      for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
      return Object.create(proto) as object;
    }
    case "trap":
      return new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : undefined) });
    case "forward":
      return new Proxy({ ...fields }, {});
    case "vm":
      return vm.runInNewContext(`(${JSON.stringify(fields)})`) as object;
  }
}
/** Seeded annotations: a random subset of the fields this item reads, with metadata held its own way. */
function annotationsFor(rand: () => number, extra: Record<string, unknown> = {}): ToolDefinition["annotations"] | undefined {
  if (rand() < 0.12) return undefined;
  const fields: Record<string, unknown> = { ...extra };
  if (rand() < 0.6) fields.readOnly = rand() < 0.75;
  if (rand() < 0.5) fields.idempotent = rand() < 0.8;
  if (rand() < 0.4) fields.repeatPolicy = "reuse-until-mutation";
  if (rand() < 0.3) fields.title = pick(rand, ["Look", "Write", "Scan"]);
  if (rand() < 0.25) fields.destructive = rand() < 0.5;
  if (rand() < 0.25) fields.openWorld = rand() < 0.5;
  if (rand() < 0.3) {
    const metadata: Record<string, unknown> = { source: "fuzz" };
    if (rand() < 0.5) metadata[OMEGA_TOOL_EXECUTION_ORDER_METADATA_KEY] = pick(rand, [OMEGA_TOOL_EXECUTION_ORDER_SERIAL, "parallel"]);
    fields.metadata = hold(pick(rand, HOLDINGS), metadata);
  }
  return hold(pick(rand, HOLDINGS), fields) as ToolDefinition["annotations"];
}

type Turn = readonly ToolCall[] | "done";
function scriptedModel(turns: readonly Turn[], lines: string[], extra: Partial<ModelProvider> = {}): ModelProvider {
  let index = 0;
  return {
    id: "scripted",
    supports: ["text", "image"],
    ...extra,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      lines.push(`offered ${normalize((request.tools ?? []).map((tool) => tool.name))}`);
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index += 1;
      return turn === "done" ? { content: "done" } : { content: "", toolCalls: turn.map((call) => ({ ...call, arguments: { ...call.arguments } })) };
    }
  };
}
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({
  id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra
});
function fuzzTool(name: string, annotations: ToolDefinition["annotations"] | undefined, events: string[], media = false): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    ...(annotations === undefined ? {} : { annotations }),
    async execute(input, context): Promise<JsonValue> {
      events.push(`start ${name}`);
      for (let step = 0; step < 3; step += 1) await Promise.resolve();
      if (media) context.emitMedia?.([{ type: "image", mimeType: "image/png", data: "ZnV6ego=" }]);
      events.push(`end ${name}`);
      return { tool: name, input: input as JsonObject };
    }
  };
}
const results = (output: { readonly toolResults: readonly { readonly name: string; readonly ok: boolean; readonly content?: JsonValue; readonly error?: string; readonly metadata?: JsonObject }[] }): string[] =>
  output.toolResults.map((result) => normalize({
    name: result.name, ok: result.ok, error: result.error ?? null,
    repeated: (result.content as JsonObject | null)?.repeated === true,
    replayed: result.metadata?.replayed === true,
    blocked: result.metadata?.journalReplayBlocked === true,
    source: result.metadata?.journalMediaSource ?? null
  }));
async function settle(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "completed";
  } catch (error) {
    return `threw ${normalize(error instanceof Error ? error.message : String(error))}`;
  }
}

describe("PPOLL-ANNOT clean-prototype digests (recorded at 706c56c75)", () => {
  it("repeatAndConcurrency: the repeat guard, the offer filter, the mutation epoch, the projection and tool concurrency", async () => {
    const rand = mulberry32(0x5eed01);
    const lines: string[] = [];
    for (let index = 0; index < 160; index += 1) {
      const events: string[] = [];
      const names = ["alpha", "bravo", "charlie"].slice(0, 1 + Math.floor(rand() * 3));
      const tools = names.map((name) => {
        const tool = fuzzTool(name, annotationsFor(rand), events);
        return rand() < 0.2 ? { ...tool, projectResultForModel: () => ({ projected: name }) } : tool;
      });
      const turns: Turn[] = [];
      const turnCount = 2 + Math.floor(rand() * 3);
      for (let turn = 0; turn < turnCount; turn += 1) {
        const calls = 1 + Math.floor(rand() * 3);
        turns.push(Array.from({ length: calls }, (_unused, n) => ({ id: `c${turn}-${n}`, name: pick(rand, names), arguments: {} })));
      }
      turns.push("done");
      const runLines: string[] = [];
      let output: Awaited<ReturnType<OmegaRuntime["run"]>> | undefined;
      const outcome = await settle(async () => {
        output = await new OmegaRuntime({
          providers: new ProviderRegistry().register(scriptedModel(turns, runLines)),
          tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
          toolConcurrency: pick(rand, [1, 4]),
          maxTurns: 8
        }).run(spec(names), { input: "Go." });
      });
      const toolMessages = output?.messages.filter((message) => message.role === "tool").map((message) => message.content) ?? [];
      lines.push(normalize({ index, outcome, events, requests: runLines, results: output === undefined ? [] : results(output), toolMessages }));
    }
    check("repeatAndConcurrency", lines);
  });

  it("mediaBypass: required and unpersisted media, journal replays and refusals, by readOnly and the step's flags", async () => {
    const rand = mulberry32(0x5eed02);
    const lines: string[] = [];
    for (let index = 0; index < 60; index += 1) {
      const events: string[] = [];
      const extra: Record<string, unknown> = rand() < 0.4 ? { resultMedia: ["image"] } : {};
      const tool = fuzzTool("media", annotationsFor(rand, extra), events, rand() < 0.6);
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const seed = pick(rand, ["none", "none", "succeeded", "failed", "started"] as const);
      if (seed !== "none") {
        const identity = new RuntimeToolJournalSequencer().identify({ id: "seed", name: "media", arguments: {} });
        const flags: Record<string, JsonValue> = {};
        if (rand() < 0.4) flags.toolResultMediaNotPersisted = true;
        if (rand() < 0.4) flags.providerToolResultMediaDenied = true;
        await journal.save({
          taskId: "fuzz-journal", epochId: "runtime", stepId: identity.stepId,
          idempotencyKey: runtimeToolJournalIdempotencyKey({ taskId: "fuzz-journal", epochId: "runtime", stepId: identity.stepId }, runtimeToolJournalTenancy({})), // the key the runtime looks the step up by since L01-F1b (port 4a), for a run with no identity
          stepKind: "activity", status: seed, input: identity.input,
          ...(seed === "succeeded" ? { result: { tool: "media", input: {} } } : {}),
          metadata: { ...identity.metadata, ...flags }
        });
      }
      const capable = rand() < 0.6;
      const runs = 1 + Math.floor(rand() * 2);
      for (let attempt = 0; attempt < runs; attempt += 1) {
        const trace = new InMemoryTraceSink();
        const runLines: string[] = [];
        let output: Awaited<ReturnType<OmegaRuntime["run"]>> | undefined;
        const outcome = await settle(async () => {
          output = await new OmegaRuntime({
            providers: new ProviderRegistry().register(scriptedModel([[{ id: `c${attempt}`, name: "media", arguments: {} }], "done"], runLines,
              capable ? { supports: ["text", "image"], toolResultMedia: ["image"] } : { supports: ["text"] })),
            tools: new ToolRegistry().register(tool),
            journal: { store: journal, runId: "fuzz-journal" },
            trace
          }).run(spec(["media"], { modalities: capable ? ["text", "image"] : ["text"] }), { input: "Go." });
        });
        const bypassed = trace.events.filter((event) => event.kind === "tool.journal_media_bypassed").map((event) => event.data.reason);
        lines.push(normalize({ index, attempt, seed, capable, outcome, events, requests: runLines, results: output === undefined ? [] : results(output), bypassed }));
      }
      const stored = (await journal.list({ taskId: "fuzz-journal" })).map((record) => ({ status: record.status, notPersisted: record.metadata?.toolResultMediaNotPersisted ?? null, denied: record.metadata?.providerToolResultMediaDenied ?? null }));
      lines.push(normalize({ index, stored }));
    }
    check("mediaBypass", lines);
  });

  it("metadataAndVerifier: the spend-budget nested-provider check and the verifier's readOnly facts", async () => {
    const rand = mulberry32(0x5eed03);
    const lines: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const events: string[] = [];
      const metadata: Record<string, unknown> = { source: "fuzz" };
      if (rand() < 0.5) metadata[OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY] = rand() < 0.7;
      if (rand() < 0.5) metadata[OMEGA_SPEND_LEDGER_ID_METADATA_KEY] = "another-ledger";
      const fields: Record<string, unknown> = {};
      if (rand() < 0.7) fields.metadata = hold(pick(rand, HOLDINGS), metadata);
      if (rand() < 0.5) fields.readOnly = rand() < 0.5;
      const spendTool = fuzzTool("nested", rand() < 0.1 ? undefined : hold(pick(rand, HOLDINGS), fields) as ToolDefinition["annotations"], events);
      const runLines: string[] = [];
      const provider: ModelProvider = {
        ...scriptedModel([[{ id: "c1", name: "nested", arguments: {} }], "done"], runLines),
        honorsMaxOutputTokens: true,
        billing: "free",
        hardBudget: { estimateInputTokens: (request: ModelRequest) => estimateHardRequestInputTokens(request.messages, request.tools) }
      };
      const spend = await settle(() => new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(spendTool),
        spendBudget: { maxRunTokens: 100_000 }
      }).run(spec(["nested"]), { input: "Go.", sessionId: "fuzz-spend" }));
      const seen: AdversarialVerifyInput[] = [];
      const names = ["read", "write"];
      const verifyTools = names.map((name) => fuzzTool(name, annotationsFor(rand), events));
      const verify = await settle(() => new OmegaRuntime({
        providers: new ProviderRegistry().register(scriptedModel([names.map((name, n) => ({ id: `v${n}`, name, arguments: {} })), "done"], runLines)),
        tools: verifyTools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approveTool: () => ({ approved: true }),
        maxTurns: 4, toolConcurrency: 1, // recorded at the old default of 1; repeatAndConcurrency fuzzes fan-out
        adversarialVerify: { verifier: { verify: async (input) => (seen.push(input), { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }) } }
      }).run(spec(names), { input: "Go.", sessionId: "fuzz-verify" }));
      lines.push(normalize({ index, spend, verify, events, requests: runLines, toolCalls: seen.map((input) => input.toolCalls) }));
    }
    check("metadataAndVerifier", lines);
  });

  it("tracesAndHints: tool.started and tool.approval.requested annotations and risk, and the MCP server's tools/list", async () => {
    const rand = mulberry32(0x5eed04);
    const lines: string[] = [];
    for (let index = 0; index < 40; index += 1) {
      const events: string[] = [];
      const names = ["one", "two", "three"];
      const tools = names.map((name) => fuzzTool(name, annotationsFor(rand, rand() < 0.3 ? { approval: { mode: "always" }, ...(rand() < 0.5 ? { risk: "low" } : {}) } : {}), events));
      const trace = new InMemoryTraceSink();
      const runLines: string[] = [];
      const outcome = await settle(() => new OmegaRuntime({
        providers: new ProviderRegistry().register(scriptedModel([names.map((name, n) => ({ id: `t${n}`, name, arguments: {} })), "done"], runLines)),
        tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
        approveTool: () => ({ approved: true }),
        unannotatedTools: pick(rand, ["allow", "ask"] as const),
        trace, toolConcurrency: 1 // recorded at the old default of 1; repeatAndConcurrency fuzzes fan-out
      }).run(spec(names), { input: "Go." }));
      const traced = trace.events
        .filter((event) => event.kind === "tool.started" || event.kind === "tool.approval.requested")
        .map((event) => ({ kind: event.kind, data: event.data }));
      // Lead ruling 192 (PPOLL-DECLARED, port fold): createMcpToolServer refuses a tool definition whose approval fields
      // only a Proxy's get trap answers when it is created (rule R); the refusal is part of the line.
      let listed: unknown;
      let withheld: unknown;
      try {
        const server = createMcpToolServer({ tools, approveTool: () => ({ approved: true }) });
        listed = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
        withheld = server.withheld;
      } catch (error) {
        listed = `threw ${normalize(error instanceof Error ? error.message : String(error))}`;
        withheld = null;
      }
      lines.push(normalize({ index, outcome, events, requests: runLines, traced, listed, withheld }));
    }
    check("tracesAndHints", lines);
  });
});
