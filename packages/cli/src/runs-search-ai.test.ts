import { InMemoryDurableRunStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownField, splitLiteral } from "./own-fields.js";
import * as runStores from "./run-stores.js";
import { runsSearchCommand } from "./runs-search.js";

const stubs = vi.hoisted(() => ({ generate: vi.fn(), resolve: vi.fn(), load: vi.fn(), augment: vi.fn() }));
vi.mock("./chat/backend-resolution.js", () => ({ resolveChatBackend: stubs.resolve }));
vi.mock("./chat/config.js", () => ({ loadChatConfig: stubs.load, augmentArgsWithConfig: stubs.augment }));
const base = { words: ["refund"], phrases: [] };
const statuses = ["queued", "running", "paused", "waiting_for_input", "succeeded", "failed", "cancelled"];
function record(id: string, extra: Record<string, unknown> = {}) {
  return { id, agent: { id: "desk-id-private", name: "Desk", instructions: "private-instructions", model: "private-model" },
    input: { input: "refund private-input" }, output: { content: "private-output" }, error: "private-error",
    metadata: { note: "private-metadata" }, status: "failed", createdAt: "2026-02-01T00:00:00.000Z", ...extra };
}
function fixture(rows: unknown[]) {
  const store = new InMemoryDurableRunStore();
  const list = vi.spyOn(store, "list").mockResolvedValue(rows as Awaited<ReturnType<typeof store.list>>);
  vi.spyOn(runStores, "withDurableRunStore").mockImplementation(async (_path, body) => body(store));
  return list;
}
function plan(value: unknown) { stubs.generate.mockResolvedValue({ content: JSON.stringify(value) }); }
async function run(args: string[]) {
  let text = "";
  const code = await runsSearchCommand(args, { stdout: (chunk) => { text += chunk; } });
  return { code, text };
}
function data(text: string): unknown { return JSON.parse(text); }
function ids(text: string) { return (ownField(data(text), "hits") as unknown[]).map((row) => ownField(row, "runId")); }
beforeEach(() => {
  vi.resetAllMocks();
  stubs.load.mockReturnValue({ backend: "fixture", model: "saved-model" });
  stubs.augment.mockReturnValue(["--backend", "fixture", "--model", "saved-model"]);
  stubs.resolve.mockResolvedValue({ ok: true, provider: { id: "fixture", generate: stubs.generate }, model: "saved-model" });
  plan(base);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("omega runs search --ai (stub provider, no network)", () => {
  it("executes a validated plan with inclusive dates, agent, error, phrases and top-k", async () => {
    const expected = { words: ["refund"], phrases: ["payment failed"], status: "failed", since: "2026-02-01", until: "2026-02-01", agent: "Desk", error: true };
    plan(expected);
    const list = fixture([
      record("hit", { input: { input: "refund payment failed" } }),
      record("phrase-miss"), record("status-miss", { status: "succeeded" }),
      record("agent-miss", { agent: { name: "Other" } }), record("error-miss", { error: "" }),
      record("late", { createdAt: "2026-02-02", input: { input: "refund payment failed" } })
    ]);
    const result = await run(["--ai", "Find refund failures", "--json", "--limit", "1"]);
    expect(result.code).toBe(0); expect(ids(result.text)).toEqual(["hit"]);
    expect(ownField(data(result.text), "plan")).toEqual(expected);
    expect(stubs.generate).toHaveBeenCalledTimes(1); expect(list).toHaveBeenCalledTimes(1);
    expect(stubs.load).toHaveBeenCalledWith(process.cwd(), process.env);
    expect(stubs.augment).toHaveBeenCalledWith([], { backend: "fixture", model: "saved-model" }, process.env);
    expect(stubs.resolve).toHaveBeenCalledWith({ env: process.env }, ["--backend", "fixture", "--model", "saved-model"], { config: { backend: "fixture", model: "saved-model" } });
  });

  it("explicit filters override validated plan fields and are reported in the effective plan", async () => {
    plan({ ...base, status: "failed", since: "2026-03-01", until: "2026-04-01", agent: "Other", error: true });
    fixture([record("hit", { status: "succeeded", error: "" }), record("miss")]);
    const result = await run(["--ai", "refund", "--status", "succeeded", "--since", "2026-01-01", "--until", "2026-02-01", "--agent", "Desk", "--error", "false", "--json"]);
    expect(result.code).toBe(0); expect(ids(result.text)).toEqual(["hit"]);
    expect(ownField(data(result.text), "plan")).toEqual({ ...base, status: "succeeded", since: "2026-01-01", until: "2026-02-01", agent: "Desk", error: false });
  });

  it("deduplicates planned words for identity ranking but retains phrase repetition", async () => {
    fixture([
      record("refund", { agent: { name: "Desk" }, input: { input: "other" }, error: "" }),
      record("competing", { agent: { name: "refund support" }, input: { input: "other" }, error: "refund" })
    ]);
    plan({ words: ["refund"], phrases: [] });
    const single = await run(["--ai", "refund", "--json", "--limit", "1"]);
    plan({ words: ["refund", "REFUND"], phrases: [] });
    const repeated = await run(["--ai", "refund", "--json", "--limit", "1"]);
    expect(ids(single.text)).toEqual(["refund"]);
    expect(ownField(data(repeated.text), "hits")).toEqual(ownField(data(single.text), "hits"));
    fixture([
      record("single", { agent: { name: "refund" }, input: { input: "other" }, error: "" }),
      record("phrase", { agent: { name: "refund refund" }, input: { input: "other" }, error: "" })
    ]);
    plan({ words: [], phrases: ["refund refund"] });
    expect(ids((await run(["--ai", "refund", "--json"])).text)).toEqual(["phrase"]);
  });

  it("supports filter-only and phrase-only plans, including stop-word phrases", async () => {
    fixture([record("hit", { input: { input: "the and" } }), record("miss", { status: "succeeded" })]);
    plan({ words: [], phrases: [], status: "failed" });
    expect(ids((await run(["--ai", "show me", "--json"])).text)).toEqual(["hit"]);
    plan({ words: [], phrases: ["the and"] });
    expect(ids((await run(["--ai", "show me", "--json"])).text)).toEqual(["hit"]);
  });

  it.each([
    null, [], {}, { words: "refund", phrases: [] }, { words: [], phrases: "refund" },
    { ...base, surprise: true }, { ...base, status: "done" }, { ...base, status: null },
    { ...base, since: "yesterday" }, { ...base, since: "2026-02-30" }, { ...base, until: "2026-01-01T00:00:00" },
    { ...base, since: "2026-03-01", until: "2026-02-01" }, { ...base, error: "false" }, { ...base, agent: 42 },
    { ...base, words: [42] }, { ...base, words: [""] }, { ...base, phrases: [" "] },
    { ...base, words: Array(33).fill("refund") }, { ...base, phrases: Array(33).fill("refund") },
    { ...base, words: ["a".repeat(257)] }, { ...base, phrases: ["a".repeat(257)] },
    { ...base, agent: "a".repeat(257) }, { ...base, words: Array(32).fill("a".repeat(256)) },
    { ...base, until: 42 }, { ...base, error: null }, { ...base, agent: "" },
    { words: [], phrases: [] }, { ...base, __proto__: null, constructor: "forbidden" }
  ])("refuses invalid plan %j even when flags would override it", async (value) => {
    fixture([record("hit")]); plan(value);
    const result = await run(["--ai", "refund", "--status", "failed", "--since", "2026-01-01", "--json"]);
    expect(result.code).toBe(1); expect(result.text).toContain("error:");
    expect(result.text).not.toContain('"hits"'); expect(stubs.generate).toHaveBeenCalledTimes(1);
  });

  it.each(["not JSON", "```json\n{}\n```", "{} {}", " ".repeat(16385)])("refuses malformed/oversize responses without repair", async (content) => {
    fixture([]); stubs.generate.mockResolvedValue({ content });
    const result = await run(["--ai", "refund"]);
    expect(result.code).toBe(1); expect(stubs.generate).toHaveBeenCalledTimes(1);
  });

  it("sends only question, allowed statuses and deduplicated agent names from the snapshot", async () => {
    fixture([record("private-run-id"), record("private-second-id"), record("third", { agent: { name: "Other" } })]);
    await run(["--ai", "refund", "--json"]);
    expect(stubs.generate).toHaveBeenCalledTimes(1);
    const request: unknown = stubs.generate.mock.calls[0]?.[0];
    expect(ownField(request, "tools")).toEqual([]);
    expect(ownField(request, "modalities")).toEqual(["text"]);
    expect(ownField(ownField(request, "agent"), "model")).toBe("saved-model");
    const messages = ownField(request, "messages") as unknown[];
    const payload = data(String(ownField(messages[messages.length - 1], "content")));
    expect(payload).toEqual({ question: "refund", statuses, agents: ["Desk", "Other"] });
    const serialized = JSON.stringify(request);
    for (const secret of ["private-input", "private-output", "private-error", "private-instructions", "private-metadata", "private-model", "private-run-id", "desk-id-private"]) expect(serialized).not.toContain(secret);
  });

  it("prints one terminal-safe plan line before hits and no raw credential", async () => {
    vi.stubEnv("OMEGA_API_KEY", "fixture-secret-value");
    fixture([]); plan({ words: [], phrases: [], agent: "Desk\n\u001b[31m\u202e fixture-secret-value" });
    const result = await run(["--ai", "refund"]);
    expect(result.code).toBe(0); expect(result.text.startsWith("Plan: ")).toBe(true);
    expect(splitLiteral(result.text.trimEnd(), "\n")).toHaveLength(2);
    expect(result.text).toContain("No runs match.");
    expect(result.text).not.toContain("\u001b"); expect(result.text).not.toContain("\u202e"); expect(result.text).not.toContain("fixture-secret-value");
    expect((await run(["--ai", "refund", "--json"])).text).not.toContain("fixture-secret-value");
  });

  it("leaves no-AI JSON, text and help byte-identical without resolving any backend", async () => {
    fixture([]);
    expect(await run(["missing", "--json"])).toEqual({ code: 0, text: '{"query":"missing","hits":[]}\n' });
    expect(await run(["missing"])).toEqual({ code: 0, text: "No runs match.\n" });
    expect((await run(["--help"])).text).toBe('omega runs search "<question>" [--limit <1..100>] [--status <s>] [--since <ISO date>] [--run-store <path>] [--json]\nDeterministic offline word search; no model call. Default limit: 20. Quoted phrases are required; other words match any field.\n--since is inclusive on startedAt (createdAt for unstarted runs); timestamps need a timezone.\n--status: queued | running | paused | waiting_for_input | succeeded | failed | cancelled\nStore default: .omega/runs.json; SQLite paths are also supported. Span data is not stored with durable runs.\nExit codes: 0 success (including no hits), 1 store failure, 2 usage error.\n');
    expect(stubs.resolve).not.toHaveBeenCalled(); expect(stubs.load).not.toHaveBeenCalled(); expect(stubs.generate).not.toHaveBeenCalled();
  });

  it("documents AI-specific filters without resolving a backend", async () => {
    const result = await run(["--ai", "--help"]);
    expect(result.code).toBe(0); expect(result.text).toContain("--until"); expect(result.text).toContain("--error");
    expect(result.text).toContain("--ai"); expect(stubs.resolve).not.toHaveBeenCalled();
  });

  it("exits 2 for the unconfigured echo fallback with setup's standard sentence", async () => {
    fixture([]); stubs.resolve.mockResolvedValue({ ok: true, provider: { generate: stubs.generate }, keylessFallback: true });
    const result = await run(["--ai", "refund"]);
    expect(result.code).toBe(2); expect(result.text).toContain("No model backend is configured yet. Ways to connect:");
    expect(result.text).toContain("omega setup"); expect(stubs.generate).not.toHaveBeenCalled();
  });

  it("does not expose backend/provider errors or retry failed calls", async () => {
    fixture([]); stubs.generate.mockRejectedValue(new Error("private-provider-detail"));
    const result = await run(["--ai", "refund"]);
    expect(result.code).toBe(1); expect(result.text).not.toContain("private-provider-detail");
    expect(stubs.generate).toHaveBeenCalledTimes(1);
    stubs.resolve.mockResolvedValue({ ok: false, message: "private-backend-detail" });
    const unresolved = await run(["--ai", "refund"]);
    expect(unresolved.code).toBe(2); expect(unresolved.text).not.toContain("private-backend-detail");
  });

  it.each([
    ["--ai", "refund", "--error", "yes"], ["--ai", "refund", "--until", "2026-02-30"],
    ["--ai", "refund", "--agent", "a".repeat(257)], ["--ai", "refund", "--since", "2026-03-01", "--until", "2026-02-01"],
    ["--ai", ""], ["--ai", "refund", "--ai"], ["refund", "--until", "2026-01-01"],
    ["refund", "--agent", "Desk"], ["refund", "--error", "true"]
  ].map((args) => ({ args })))("rejects invalid argv before model invocation %j", async ({ args }) => {
    fixture([]); expect((await run(args)).code).toBe(2); expect(stubs.generate).not.toHaveBeenCalled();
  });
});
