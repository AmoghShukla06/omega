import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import {
  MEMORY_SCOPE_BINDING_FLAG,
  isTenantBoundScope,
  memoryScopeBindingRefusal,
  memoryScopeReachability,
  memoryScopeUnboundQueryRefusal
} from "./memory-scope-binding.js";

function capture(): { io: MemoryCommandIo; text: () => string; json: () => Record<string, unknown> } {
  const buf: string[] = [];
  return {
    io: { stdout: { write: (v: string) => void buf.push(v) }, stdin: process.stdin },
    text: () => buf.join(""),
    json: () => JSON.parse(buf.join("")) as Record<string, unknown>
  };
}

describe("scope binding law", () => {
  it("knows which scopes bind to a tenant and which flag names it", () => {
    for (const scope of ["workspace", "agent", "user", "org", "session"]) {
      expect(isTenantBoundScope(scope)).toBe(true);
      expect(MEMORY_SCOPE_BINDING_FLAG[scope]).toMatch(/^--/);
    }
    expect(isTenantBoundScope("global")).toBe(false);
  });

  it("refuses an EXPLICIT tenant-bound scope with no id, naming the flag", () => {
    const refusal = memoryScopeBindingRefusal({
      command: "memory search",
      explicitScopes: ["workspace"],
      bindings: {}
    });
    expect(refusal?.message).toContain("--scope workspace requires --workspace-id");
    // GATE-CT-012 — the same facts, in the shape a --json consumer reads.
    expect(refusal?.code).toBe("memory-scope-binding-missing");
    expect(refusal?.remedies).toEqual(["--workspace-id <id>"]);
  });

  it("does not refuse when the id is present, nor when no scope was named", () => {
    expect(
      memoryScopeBindingRefusal({ command: "memory search", explicitScopes: ["workspace"], bindings: { workspace: "w" } })
    ).toBeUndefined();
    expect(memoryScopeBindingRefusal({ command: "memory search", explicitScopes: [], bindings: {} })).toBeUndefined();
    expect(
      memoryScopeBindingRefusal({ command: "memory search", explicitScopes: ["global"], bindings: {} })
    ).toBeUndefined();
  });

  it("explains an empty result by naming the unreachable scopes and their counts", () => {
    const reach = memoryScopeReachability({
      records: [{ scope: "workspace" }, { scope: "workspace" }, { scope: "agent" }, { scope: "global" }],
      bindings: {}
    });
    expect(reach?.unreachable).toEqual([
      { scope: "workspace", count: 2, flag: "--workspace-id", ids: [] },
      { scope: "agent", count: 1, flag: "--agent-id", ids: [] }
    ]);
    expect(reach?.message).toContain("--workspace-id");
  });

  // GATE-CT-006 — the store already knows which tenant the operator meant. Quoting it turns
  // "name it with --workspace-id <id>" into a command that can be pasted.
  it("names the distinct tenant ids the store actually holds, capped and sorted", () => {
    const one = memoryScopeReachability({
      records: [{ scope: "workspace", workspaceId: "qa-ws" }, { scope: "workspace", workspaceId: "qa-ws" }],
      bindings: {}
    });
    expect(one?.unreachable[0]).toEqual({ scope: "workspace", count: 2, flag: "--workspace-id", ids: ["qa-ws"] });
    expect(one?.message).toContain("--workspace-id qa-ws");

    const many = memoryScopeReachability({
      records: Array.from({ length: 8 }, (_unused, index) => ({ scope: "workspace", workspaceId: `ws-${index}` })),
      bindings: {}
    });
    expect(many?.unreachable[0]?.ids).toEqual(["ws-0", "ws-1", "ws-2", "ws-3", "ws-4"]);
    // With more than one tenant present there is no single id to suggest, so the flag stays generic.
    expect(many?.message).toContain("--workspace-id <id>");
  });

  // GATE-CT-006 — the refusal is narrow on purpose. Only a query that named NO tenant and declared
  // NO scope is refused; every other empty result is a real answer and keeps its exit 0 plus hint.
  describe("a query that names no tenant at all", () => {
    const reachability = memoryScopeReachability({
      records: [{ scope: "workspace", workspaceId: "qa-ws" }],
      bindings: {}
    });

    it("is refused, naming the flag and the id the store holds", () => {
      const refusal = memoryScopeUnboundQueryRefusal({
        command: "memory search",
        explicitScopes: [],
        bindings: {},
        reachability
      });
      expect(refusal?.message).toContain("--workspace-id qa-ws");
      expect(refusal?.message).toContain("it named no tenant");
      expect(refusal?.message).toContain("--scope global");
      expect(refusal?.code).toBe("memory-scope-tenant-unnamed");
      // The remedies are pasteable, and include the id the store actually holds.
      expect(refusal?.remedies).toEqual(["--workspace-id qa-ws", "--scope global"]);
      expect(refusal?.unreachableScopes).toEqual([
        { scope: "workspace", count: 1, flag: "--workspace-id", ids: ["qa-ws"] }
      ]);
    });

    it("is NOT refused when the query named a tenant, declared a scope, or reached everything", () => {
      expect(
        memoryScopeUnboundQueryRefusal({
          command: "memory search",
          explicitScopes: [],
          bindings: { agent: "a-1" },
          reachability
        })
      ).toBeUndefined();
      expect(
        memoryScopeUnboundQueryRefusal({
          command: "memory search",
          explicitScopes: ["global"],
          bindings: {},
          reachability
        })
      ).toBeUndefined();
      expect(
        memoryScopeUnboundQueryRefusal({
          command: "memory search",
          explicitScopes: [],
          bindings: {},
          reachability: undefined
        })
      ).toBeUndefined();
    });
  });

  it("says nothing when every record was reachable", () => {
    expect(memoryScopeReachability({ records: [{ scope: "global" }], bindings: {} })).toBeUndefined();
    expect(
      memoryScopeReachability({ records: [{ scope: "workspace" }], bindings: { workspace: "w" } })
    ).toBeUndefined();
  });
});

describe("put and search agree about scope (WA-CLI2-003 / OMEGA-QA-025)", () => {
  let dir: string;
  let store: string;

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-scope-sym-"));
    store = path.join(dir, "memory.json");
    const put = capture();
    const code = await memoryCommand(
      ["put", "--content", "Production requires two approvals", "--importance", "0.8",
       "--scope", "workspace", "--workspace-id", "qa-workspace", "--store", store],
      put.io
    );
    expect(code ?? 0).toBe(0);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // GATE-CT-006 / QA-0165 — this expectation MOVES, deliberately. OMEGA-QA-025 made the empty
  // result explain itself but still returned it as a successful answer, so a caller reading the
  // exit code still learned "nothing is stored" about a record the store had just accepted. Zero
  // rows caused by an unnamed tenant is now refused by name, the same way `memory put` refuses the
  // write. The refusal is strictly more than the old hint: it also quotes the id to re-run with.
  it("a search that omits the workspace id is REFUSED, naming the flag and the id to re-run with", async () => {
    // GATE-CT-012 — under --json the refusal is now a parseable envelope with exit 1 rather than a
    // thrown string. The requirement it encodes is unchanged and is asserted on the payload.
    const out = capture();
    const code = await memoryCommand(["search", "--query", "Production", "--store", store, "--json"], out.io);
    expect(code).toBe(1);
    const payload = JSON.parse(out.text()) as { ok: boolean; error: { message: string } };
    expect(payload.ok).toBe(false);
    expect(payload.error.message).toMatch(/--workspace-id qa-workspace/u);
    expect(payload.error.message).toMatch(/it named no tenant/u);
    // Nothing was printed as if it were an answer. (`count` does appear, but as the per-scope tally
    // inside unreachableScopes — the top-level result fields are what must be absent.)
    const asRecord = payload as unknown as Record<string, unknown>;
    expect(asRecord.results).toBeUndefined();
    expect(asRecord.count).toBeUndefined();
    expect(asRecord.hint).toBeUndefined();
  });

  // The narrow half: a query that DID name its scope is well-formed, so its empty result is a real
  // answer and still carries the explanation rather than a refusal.
  it("a search restricted to --scope global still returns an explained empty result", async () => {
    const out = capture();
    const code = await memoryCommand(
      ["search", "--query", "Production", "--scope", "global", "--store", store, "--json"],
      out.io
    );
    expect(code ?? 0).toBe(0);
    const payload = out.json();
    expect(payload.count).toBe(0);
    expect(payload.hint, "an empty recall result must say why").toBeDefined();
    expect(payload.unreachableScopes).toEqual([
      { scope: "workspace", count: 1, flag: "--workspace-id", ids: ["qa-workspace"] }
    ]);
  });

  it("the same search WITH the workspace id returns the record", async () => {
    const out = capture();
    await memoryCommand(
      ["search", "--query", "Production", "--workspace-id", "qa-workspace", "--store", store, "--json"],
      out.io
    );
    const payload = out.json();
    expect(payload.count).toBe(1);
    expect(payload.hint).toBeUndefined();
  });

  /**
   * GATE-CT-012 — the regression my own QA-0165 fix introduced. The success path of these commands
   * is JSON under `--json`; the refusal path was prose on stderr, so a consumer that could parse
   * every success got unparseable bytes the moment a query was refused.
   */
  it("renders the refusal as JSON under --json, and leaves the human path on stderr", async () => {
    const json = capture();
    const code = await memoryCommand(["search", "--query", "Production", "--store", store, "--json"], json.io);

    expect(code).toBe(1);
    const payload = JSON.parse(json.text()) as {
      ok: boolean;
      error: { code: string; command: string; message: string; remedies: string[] };
    };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("memory-scope-tenant-unnamed");
    expect(payload.error.command).toBe("memory search");
    expect(payload.error.remedies).toContain("--workspace-id qa-workspace");
    expect(payload.error.message).toContain("it named no tenant");

    // Without --json the refusal still throws, so it reaches stderr and nothing lands on stdout.
    const human = capture();
    await expect(
      memoryCommand(["search", "--query", "Production", "--store", store], human.io)
    ).rejects.toThrow(/it named no tenant/u);
    expect(human.text()).toBe("");
  });

  it("keeps the success path at exit 0 with its normal payload", async () => {
    const out = capture();
    const code = await memoryCommand(
      ["search", "--query", "Production", "--workspace-id", "qa-workspace", "--store", store, "--json"],
      out.io
    );
    expect(code ?? 0).toBe(0);
    expect((out.json() as { count: number }).count).toBe(1);
  });

  // QA-0165 — the row's own recipe: export a bundle, replay it with the two documented queries.
  // The bundle is an exported artifact with no ambient workspace, so an unnamed tenant cannot be
  // guessed; it is refused with the tenant the bundle itself carries, and answers once named.
  it("snapshot replay refuses an unnamed tenant and answers when the bundle's workspace is named", async () => {
    const bundle = path.join(dir, "current.json");
    const exported = capture();
    expect(
      (await memoryCommand(["snapshot", "export", "--out", bundle, "--store", store, "--json"], exported.io)) ?? 0
    ).toBe(0);

    const refused = capture();
    const refusedCode = await memoryCommand(
      ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?", "--json"],
      refused.io
    );
    expect(refusedCode).toBe(1);
    const refusal = JSON.parse(refused.text()) as { ok: boolean; error: { command: string; message: string } };
    expect(refusal.ok).toBe(false);
    expect(refusal.error.command).toBe("memory snapshot replay");
    expect(refusal.error.message).toMatch(/--workspace-id qa-workspace/u);
    // No replay context was rendered as if the query had been answered.
    expect(refused.text()).not.toContain("\"rendered\"");

    const answered = capture();
    expect(
      (await memoryCommand(
        ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?",
         "--workspace-id", "qa-workspace", "--json"],
        answered.io
      )) ?? 0
    ).toBe(0);
    const payload = answered.json();
    expect(String(payload.rendered)).toContain("Production requires two approvals");
    expect((payload.context as { entries: readonly unknown[] }).entries).toHaveLength(1);
  });

  // the replay decides "reached nothing" from the assembled entries and blocks, not from the
  // rendered text. A question-shaped query that recalls nothing still renders the empty-recall answer
  // line, so the text is not blank; the replay must explain the empty result all the same.
  it("snapshot replay restricted to --scope global explains its empty result beside the empty-recall answer line", async () => {
    const bundle = path.join(dir, "current.json");
    const exported = capture();
    expect(
      (await memoryCommand(["snapshot", "export", "--out", bundle, "--store", store, "--json"], exported.io)) ?? 0
    ).toBe(0);

    const out = capture();
    const code = await memoryCommand(
      ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?",
       "--scope", "global", "--json"],
      out.io
    );
    expect(code ?? 0).toBe(0);
    const payload = out.json();
    expect((payload.context as { entries: readonly unknown[] }).entries).toHaveLength(0);
    // The rendered text carries the answer line, so it is not blank even though nothing was recalled.
    expect(String(payload.rendered)).toContain("not in memory");
    expect(payload.hint, "an empty replay must say why").toBeDefined();
    expect(payload.unreachableScopes).toEqual([
      { scope: "workspace", count: 1, flag: "--workspace-id", ids: ["qa-workspace"] }
    ]);
  });

  // the other side of the same decision: a replay whose budget cut every recalled record did
  // reach a record, so it is not refused as unreachable. Its rendered text names the omitted record.
  it("snapshot replay that reached a record but fit none in the budget is not refused as unreachable", async () => {
    const put = capture();
    expect(
      (await memoryCommand(
        ["put", "--content", "Production requires a change ticket", "--importance", "0.8",
         "--scope", "global", "--store", store],
        put.io
      )) ?? 0
    ).toBe(0);
    const bundle = path.join(dir, "current.json");
    const exported = capture();
    expect(
      (await memoryCommand(["snapshot", "export", "--out", bundle, "--store", store, "--json"], exported.io)) ?? 0
    ).toBe(0);

    const out = capture();
    const code = await memoryCommand(
      ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?",
       "--context-budget", "1", "--json"],
      out.io
    );
    expect(code ?? 0).toBe(0);
    const payload = out.json();
    expect(payload.ok).toBeUndefined();
    const context = payload.context as { entries: readonly unknown[]; omitted: number };
    expect(context.entries).toHaveLength(0);
    expect(context.omitted).toBeGreaterThan(0);
    expect(String(payload.rendered)).toContain("Omitted memories due to budget");
    expect(payload.hint).toBeUndefined();
  });

  // the replay agent's own working-memory block is pinned for whatever tenant is named (here:
  // none), so it is not evidence that the replay reached a tenant-scoped record. A pack whose only
  // content is that block reached nothing, and the unnamed tenant is refused exactly as an empty pack is.
  it("snapshot replay whose pack holds only the agent's working-memory block refuses the unnamed tenant", async () => {
    // The managed working-memory tag of the default replay agent and session with no tenant named
    // (agent, namespace, org, workspace, owner, scope, session id), as @omega/core pins it.
    const tuple = ["snapshot-replay-agent", null, null, null, null, "session", "snapshot-replay"];
    const tag = `omega:working:v1:${createHash("sha256").update(JSON.stringify(tuple)).digest("hex")}`;
    const block = capture();
    expect(
      (await memoryCommand(
        ["block", "create", "--label", "Working memory", "--content", "{\"goal\":\"ship the release\"}",
         "--scope", "session", "--tag", tag, "--agent-id", "snapshot-replay-agent",
         "--metadata", "{\"sessionId\":\"snapshot-replay\"}", "--store", store, "--json"],
        block.io
      )) ?? 0
    ).toBe(0);
    const bundle = path.join(dir, "current.json");
    const exported = capture();
    expect(
      (await memoryCommand(["snapshot", "export", "--out", bundle, "--store", store, "--json"], exported.io)) ?? 0
    ).toBe(0);

    // Naming the replay's own session pins the same block: it is in the bundle and the replay renders it.
    const named = capture();
    expect(
      (await memoryCommand(
        ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?",
         "--session-id", "snapshot-replay", "--json"],
        named.io
      )) ?? 0
    ).toBe(0);
    const namedPayload = named.json();
    expect(String(namedPayload.rendered)).toContain("ship the release");
    expect((namedPayload.context as { entries: readonly unknown[] }).entries).toHaveLength(0);

    const refused = capture();
    const refusedCode = await memoryCommand(
      ["snapshot", "replay", "--bundle", bundle, "--query", "What does production require?", "--json"],
      refused.io
    );
    expect(refusedCode).toBe(1);
    const refusal = JSON.parse(refused.text()) as {
      ok: boolean;
      error: { code: string; command: string; message: string };
    };
    expect(refusal.ok).toBe(false);
    expect(refusal.error.code).toBe("memory-scope-tenant-unnamed");
    expect(refusal.error.command).toBe("memory snapshot replay");
    expect(refusal.error.message).toMatch(/--workspace-id qa-workspace/u);
    expect(refused.text()).not.toContain("\"rendered\"");
  });

  it("`--scope workspace` with no id is REFUSED, exactly as `memory put` refuses it", async () => {
    const out = capture();
    await expect(
      memoryCommand(["search", "--query", "Production", "--scope", "workspace", "--store", store], out.io)
    ).rejects.toThrow(/--scope workspace requires --workspace-id/);

    // The write side has refused this all along; the two now say the same thing.
    const write = capture();
    await expect(
      memoryCommand(["put", "--content", "x", "--importance", "0.5", "--scope", "workspace", "--store", store], write.io)
    ).rejects.toThrow(/workspaceId/);
  });

  it("`memory list` still shows the record, which is why the silent search was misleading", async () => {
    const out = capture();
    await memoryCommand(["list", "--store", store, "--json"], out.io);
    expect(out.json().count).toBe(1);
  });
});
