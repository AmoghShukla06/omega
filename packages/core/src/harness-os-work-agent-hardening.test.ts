import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createArtifactFs } from "./harness-os-artifact-fs.js";
import type { ArtifactFS } from "./harness-os-artifact-fs.js";
import { hashCanonical } from "./harness-os-memory-event-log.js";
import {
  ALWAYS_ASK_ACTION_CLASSES,
  AUTONOMY_ORDER,
  WORK_CATEGORIES,
  WORK_CATEGORY_IDS,
  assertActionClassFloor,
  assertCategoryTierMeetsFloor,
  autonomyToApprovalPolicy,
  bindCitations,
  buildProofPack,
  defineWorkAgent,
  isWorkAgentError,
  tierMeetsFloor,
  tightenApprovalPolicy,
  verifyProofPack
} from "./harness-os/work-agent/index.js";
import type { WorkAutonomyTier, WorkCategory } from "./harness-os/work-agent/types.js";

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "omega-wa-hard-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const TIERS: WorkAutonomyTier[] = ["free", "ask_first", "always_ask"];
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return isWorkAgentError(e) ? e.code : `other:${(e as Error).message}`;
  }
  return "no-error";
};

describe("safety floor: exhaustive over every category and tier", () => {
  it("tierMeetsFloor is the total order free < ask_first < always_ask for all 9 pairs", () => {
    for (const tier of TIERS) {
      for (const floor of TIERS) {
        expect(tierMeetsFloor(tier, floor)).toBe(AUTONOMY_ORDER[tier] >= AUTONOMY_ORDER[floor]);
      }
    }
    expect(tierMeetsFloor("free", "always_ask")).toBe(false);
    expect(tierMeetsFloor("always_ask", "free")).toBe(true);
  });

  it("every (category, requested tier) is accepted iff the tier meets the category's floor, at define time", () => {
    for (const cfg of WORK_CATEGORIES) {
      for (const tier of TIERS) {
        const outcome = codeOf(() => defineWorkAgent({ sandbox: "local", name: "f", autonomy: { [cfg.category]: tier } }));
        expect(outcome).toBe(tierMeetsFloor(tier, cfg.autonomyFloor) ? "no-error" : "floor_violation");
        expect(codeOf(() => assertCategoryTierMeetsFloor(cfg.category, tier, cfg.autonomyFloor))).toBe(outcome);
      }
    }
  });

  it("a refused override changes nothing: a later define still gets the table's default", () => {
    const strict = WORK_CATEGORIES.find((c) => c.autonomyFloor !== "free")!;
    expect(codeOf(() => defineWorkAgent({ name: "x", autonomy: { [strict.category]: "free" } }))).toBe("floor_violation");
    const fine = defineWorkAgent({ sandbox: "local", name: "y" });
    expect(fine.categories.find((c) => c.category === strict.category)!.defaultAutonomy).toBe(strict.defaultAutonomy);
  });

  it("every always-ask action class refuses free and ask_first and accepts always_ask; anything else is unknown_action_class", () => {
    for (const cls of ALWAYS_ASK_ACTION_CLASSES) {
      expect(codeOf(() => assertActionClassFloor(cls, "free"))).toBe("floor_violation");
      expect(codeOf(() => assertActionClassFloor(cls, "ask_first"))).toBe("floor_violation");
      expect(codeOf(() => assertActionClassFloor(cls, "always_ask"))).toBe("no-error");
    }
    for (const bogus of ["", "PAYMENTS", "payments ", "__proto__", "constructor", "toString", "payment"]) {
      expect(codeOf(() => assertActionClassFloor(bogus, "always_ask"))).toBe("unknown_action_class");
    }
    expect([...ALWAYS_ASK_ACTION_CLASSES].sort()).toEqual(["accept_legal_terms", "credential_handling", "delete_user_data", "payments", "send_comms_as_user", "sensitive_site"]);
  });

  it("no tier can express 'allow': every tier binds to require_approval, tighten can only reach deny and never loosens", () => {
    for (const tier of TIERS) expect(autonomyToApprovalPolicy(tier)).toEqual({ riskyActions: "require_approval" });
    const base = autonomyToApprovalPolicy("free");
    expect(tightenApprovalPolicy(base, "deny")).toEqual({ riskyActions: "deny" });
    expect(tightenApprovalPolicy(base, undefined)).toBe(base);
    expect(tightenApprovalPolicy({ riskyActions: "deny" }, undefined)).toEqual({ riskyActions: "deny" });
    expect(tightenApprovalPolicy({ riskyActions: "deny" }, "deny")).toEqual({ riskyActions: "deny" });
  });

  it("override keys: unknown, inherited and prototype-ish category names are refused", () => {
    for (const key of ["research ", "Research", "", "__proto__", "constructor", "toString", "payments"]) {
      const autonomy = Object.fromEntries([[key, "always_ask"]]);
      expect(codeOf(() => defineWorkAgent({ name: "k", autonomy: autonomy as never }))).toBe("unknown_category");
    }
  });

  it("the category table cannot be loosened through a returned reference", () => {
    const def = defineWorkAgent({ sandbox: "local", name: "m" });
    const victim = def.categories[0]! as { defaultAutonomy: WorkAutonomyTier; toolGrants: string[] };
    try {
      victim.defaultAutonomy = "free";
      victim.toolGrants.push("rm_everything");
    } catch {
      /* frozen: strict mode throws */
    }
    const second = defineWorkAgent({ sandbox: "local", name: "n" });
    const again = second.categories[0]!;
    const original = WORK_CATEGORIES[0]!;
    expect(again.defaultAutonomy).toBe(original.defaultAutonomy);
    expect(again.toolGrants).not.toContain("rm_everything");
    expect(WORK_CATEGORY_IDS).toHaveLength(7);
  });

  it("a launch-read-only category always graduates to deny, whatever the caller asks to tighten", async () => {
    const work = await defineWorkAgent({ sandbox: "local", name: "ro", rootDir: scratch() }).start();
    try {
      const readOnly = work.categories.filter((c) => c.launchReadOnly === true);
      expect(readOnly.length).toBeGreaterThan(0);
      for (const cfg of readOnly) {
        const spec = work.graduateCategory(cfg.category, { accountId: "acct", tighten: undefined });
        expect(spec.approvalPolicy).toEqual({ riskyActions: "deny" });
      }
    } finally {
      await work.stop();
    }
  });

  it("grants: blank or missing names are invalid_config; names outside the allowlist are grant_out_of_category", async () => {
    const work = await defineWorkAgent({ sandbox: "local", name: "g", rootDir: scratch() }).start();
    try {
      const cat: WorkCategory = "research";
      expect(codeOf(() => work.graduateCategory(cat, { accountId: "a", toolGrants: [{ name: "" } as never] }))).toBe("invalid_config");
      expect(codeOf(() => work.graduateCategory(cat, { accountId: "a", toolGrants: [{ name: "shell_exec" } as never] }))).toBe("grant_out_of_category");
      expect(codeOf(() => work.graduateCategory(cat, { accountId: "a", skillGrants: [{ name: "WEB_SEARCH" } as never] }))).toBe("grant_out_of_category");
      expect(codeOf(() => work.graduateCategory("nope" as never, { accountId: "a" }))).not.toBe("no-error");
    } finally {
      await work.stop();
    }
  });
});

describe("proof pack: forgery that re-seals the hash is still caught by the consistency checks", () => {
  const sha = (c: string) => c.repeat(64);
  const baseInput = () => ({
    task: { id: "t1" },
    answer: "42",
    citation: {
      binding: { protocol: "omega-citation-binding/v1" as const, ok: true, bindings: [{ claimId: "c1", resolvedSourceIds: ["s1"] }], refusals: [], unclaimedSources: [] },
      sources: [{ id: "s1", sourceUrl: "https://e.example", capturedAt: "2026-01-01T00:00:00.000Z", artifactHash: sha("a") }]
    },
    reconciliation: [{ protocol: "omega-reconciliation-receipt/v1" as const, ok: true, checks: [{ id: "k", kind: "row_count" as const, description: "d", expected: 1, observed: 1, passed: true }], refusals: [] }],
    artifacts: [{ name: "a.txt", content: new TextEncoder().encode("hello") }, { name: "ref.bin", sha256: sha("b"), bytes: 10 }],
    now: () => "2026-01-01T00:00:00.000Z"
  });
  /** Edit the pack body and re-seal it, as a forger who knows the algorithm would. */
  function reseal(pack: ReturnType<typeof buildProofPack>, edit: (body: Record<string, any>) => void) {
    const { integrity: _i, ...body } = JSON.parse(JSON.stringify(pack));
    edit(body);
    return { ...body, integrity: { algorithm: "sha256", hash: hashCanonical(body) } };
  }
  const codes = (bundle: unknown) => verifyProofPack(bundle).violations.map((v) => v.code);

  it("the honest pack verifies, and its violations are empty", () => {
    expect(verifyProofPack(buildProofPack(baseInput()))).toMatchObject({ ok: true, violations: [], checkedArtifacts: 2, embeddedArtifacts: 1 });
  });

  it("a re-sealed citation that says ok while a claim resolves no source is flagged", () => {
    const forged = reseal(buildProofPack(baseInput()), (b) => { b.citation.binding.bindings[0].resolvedSourceIds = []; });
    expect(codes(forged)).toContain("citation_inconsistent");
  });

  it("a re-sealed citation whose source has no valid content address is flagged", () => {
    const forged = reseal(buildProofPack(baseInput()), (b) => { b.citation.sources[0].artifactHash = "not-a-hash"; });
    expect(codes(forged)).toContain("citation_inconsistent");
  });

  it("a re-sealed reconciliation that says ok while a check did not pass is flagged", () => {
    const forged = reseal(buildProofPack(baseInput()), (b) => { b.reconciliation[0].checks[0].passed = false; });
    expect(codes(forged)).toContain("reconciliation_inconsistent");
  });

  it("a re-sealed artifact reference with a bad content address or negative size is flagged", () => {
    for (const edit of [(a: any) => { a.sha256 = "zz"; }, (a: any) => { a.bytes = -4; }, (a: any) => { a.bytes = 1.5; }]) {
      const forged = reseal(buildProofPack(baseInput()), (b) => edit(b.artifacts[1]));
      expect(codes(forged)).toContain("artifact_malformed");
    }
  });

  it("an embedded artifact swapped for other bytes with a matching size is caught by the content address", () => {
    const forged = reseal(buildProofPack(baseInput()), (b) => { b.artifacts[0].storage.content = Buffer.from("jello").toString("base64"); });
    expect(codes(forged)).toContain("artifact_hash_mismatch");
  });

  it("an embedded artifact with its content removed is artifact_content_missing", () => {
    const forged = reseal(buildProofPack(baseInput()), (b) => { delete b.artifacts[0].storage.content; });
    expect(codes(forged)).toContain("artifact_content_missing");
  });

  it("structurally non-pack input throws, hostile pack-shaped input reports and never throws", () => {
    for (const bad of [null, undefined, 5, "pack", [], {}, { protocol: "omega-proof-pack/v1" }, { protocol: "other", integrity: {} }]) {
      expect(() => verifyProofPack(bad)).toThrow();
    }
    const hostile = { protocol: "omega-proof-pack/v1", integrity: { algorithm: "sha256", hash: 5 }, artifacts: [null, 3, { storage: null }, { storage: { embedded: true, content: 5 }, name: 5 }], citation: 7, reconciliation: [null, "x"] };
    const result = verifyProofPack(hostile);
    expect(result.ok).toBe(false);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it("build input is validated: blank task id, non-string answer, bad embed limit, content-less artifact", () => {
    const base = baseInput();
    for (const bad of [{ ...base, task: { id: "  " } }, { ...base, answer: 5 as never }, { ...base, embedMaxBytes: -1 }, { ...base, embedMaxBytes: 1.5 }, { ...base, artifacts: [{ name: "x" } as never] }, { ...base, artifacts: [{ name: " ", content: new Uint8Array(1) }] }, null as never]) {
      expect(codeOf(() => buildProofPack(bad as never))).toBe("invalid_config");
    }
  });

  it("embedding boundary: an artifact exactly at embedMaxBytes is embedded, one byte over is referenced", () => {
    const at = buildProofPack({ ...baseInput(), artifacts: [{ name: "x", content: new Uint8Array(8) }], embedMaxBytes: 8 });
    const over = buildProofPack({ ...baseInput(), artifacts: [{ name: "x", content: new Uint8Array(9) }], embedMaxBytes: 8 });
    expect(at.artifacts[0]!.storage).toMatchObject({ embedded: true });
    expect(over.artifacts[0]!.storage).toMatchObject({ embedded: false, reason: "oversize" });
    expect(verifyProofPack(over).ok).toBe(true);
  });

  it("property: any single-byte flip anywhere in the serialized pack is detected", () => {
    const pack = buildProofPack(baseInput());
    const text = JSON.stringify(pack);
    let detected = 0;
    let parseable = 0;
    for (let i = 0; i < text.length; i += 7) {
      const flipped = text.slice(0, i) + (text[i] === "a" ? "b" : "a") + text.slice(i + 1);
      let parsed: unknown;
      try {
        parsed = JSON.parse(flipped);
      } catch {
        continue;
      }
      if (flipped === text) continue;
      parseable += 1;
      let ok = true;
      try {
        ok = verifyProofPack(parsed).ok;
      } catch {
        ok = false; // no longer pack-shaped: also detected
      }
      if (!ok) detected += 1;
    }
    expect(parseable).toBeGreaterThan(50);
    expect(detected).toBe(parseable);
  });
});

describe("citation binding: store faults and malformed claims", () => {
  function store(): ArtifactFS {
    return createArtifactFs({ root: scratch() });
  }
  const src = (id: string, hash: string) => ({ id, sourceUrl: `https://x/${id}`, capturedAt: "2026-01-01T00:00:00.000Z", artifactHash: hash });

  it("a store whose verify() throws yields a source_not_archived refusal, not a crash", async () => {
    const fs = store();
    const ref = await fs.put("page", { kind: "snapshot", label: "p" });
    const broken = { ...fs, verify: async () => { throw new Error("disk read error"); } } as unknown as ArtifactFS;
    const result = await bindCitations({ claims: [{ id: "c", text: "t", citations: ["s"] }] }, [src("s", ref.sha256!)], broken);
    expect(result.ok).toBe(false);
    expect(result.refusals.map((r) => r.code)).toEqual(["source_not_archived"]);
  });

  it("a tampered stored source is not 'archived' (the content address no longer matches)", async () => {
    const root = scratch();
    const fs = createArtifactFs({ root });
    const ref = await fs.put("original page", { kind: "snapshot", label: "p" });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path.join(root, ref.sha256!.slice(0, 2), ref.sha256!), "edited page");
    const result = await bindCitations({ claims: [{ id: "c", text: "t", citations: ["s"] }] }, [src("s", ref.sha256!)], fs);
    expect(result.refusals.map((r) => r.code)).toEqual(["source_not_archived"]);
  });

  it("citations that are not an array of ids are invalid_report, not iterated character by character", async () => {
    const fs = store();
    for (const citations of ["src-1", 5, [5], [null], { 0: "s" }]) {
      await expect(bindCitations({ claims: [{ id: "c", text: "t", citations: citations as never }] }, [], fs)).rejects.toMatchObject({ code: "invalid_report" });
    }
  });

  it("one source cited by 200 claims is verified once; a duplicated citation in one claim resolves twice but binds once per id", async () => {
    const fs = store();
    const ref = await fs.put("shared", { kind: "snapshot", label: "p" });
    let verifies = 0;
    const counting = { ...fs, verify: async (r: Parameters<ArtifactFS["verify"]>[0]) => { verifies += 1; return fs.verify(r); } } as unknown as ArtifactFS;
    const claims = Array.from({ length: 200 }, (_, i) => ({ id: `c${i}`, text: `t${i}`, citations: ["s", "s"] }));
    const result = await bindCitations({ claims }, [src("s", ref.sha256!)], counting);
    expect(result.ok).toBe(true);
    expect(verifies).toBe(1);
    expect(result.bindings).toHaveLength(200);
    expect(result.unclaimedSources).toEqual([]);
  });

  it("mixed outcomes: each claim gets exactly its own refusals, in claim order", async () => {
    const fs = store();
    const good = await fs.put("good", { kind: "snapshot", label: "g" });
    const result = await bindCitations(
      { claims: [
        { id: "ok", text: "t", citations: ["good"] },
        { id: "none", text: "t", citations: [] },
        { id: "dangling", text: "t", citations: ["ghost"] },
        { id: "badhash", text: "t", citations: ["bad"] },
        { id: "mixed", text: "t", citations: ["good", "ghost"] }
      ] },
      [src("good", good.sha256!), src("bad", "xyz")],
      fs
    );
    expect(result.refusals.map((r) => [r.claimId, r.code])).toEqual([
      ["none", "unsourced_claim"],
      ["dangling", "dangling_citation"],
      ["badhash", "source_not_archived"],
      ["mixed", "dangling_citation"]
    ]);
    expect(result.bindings.find((b) => b.claimId === "mixed")!.resolvedSourceIds).toEqual(["good"]);
    expect(result.ok).toBe(false);
  });
});
