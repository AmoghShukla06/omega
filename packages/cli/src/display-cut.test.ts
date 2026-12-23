import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as cliMain from "./cli-main.js";

// A display
// cut of free text is masked as cut, a date/hash field is masked first and then shape-checked, and every bare cut in the
// CLI outside chat/ is classified. Values here are synthetic.

type Helpers = {
  readonly cutForDisplay?: (text: string, max: number, suffix?: string) => string;
  readonly cutShaped?: (value: string, max: number, shape: RegExp) => string;
  readonly DATE_SHAPE?: RegExp;
  readonly HEX_SHAPE?: RegExp;
  readonly DIGEST_SHAPE?: RegExp;
};
/** Read through a dynamic import, so this file compiles where the helper module does not exist yet (the red commit). */
async function helpers(): Promise<Required<Helpers>> {
  const module = (await import("./display-cut.js").catch(() => ({}))) as Helpers;
  expect(typeof module.cutForDisplay).toBe("function");
  return module as Required<Helpers>;
}
const CREDENTIAL = `ORCHIDAA${"Kq7".repeat(40)}`;
const HEX_CREDENTIAL = "e3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8";
afterEach(() => {
  delete process.env.OMEGA_DISPLAY_CUT_API_KEY;
  delete process.env.OMEGA_DISPLAY_CUT_HEX_TOKEN;
});

describe("cutForDisplay and cutShaped", () => {
  it("a cut ending inside a registered value leaves none of it; text that is not cut is unchanged", async () => {
    const { cutForDisplay } = await helpers();
    process.env.OMEGA_DISPLAY_CUT_API_KEY = CREDENTIAL;
    for (const max of [10, 12, 20, 60]) {
      const out = cutForDisplay(`id ${CREDENTIAL} tail`, max);
      expect(out, String(max)).not.toContain("ORCH");
      expect(out.startsWith("id "), String(max)).toBe(true);
    }
    expect(cutForDisplay("short text", 60)).toBe("short text");
    expect(cutForDisplay(`${"word ".repeat(30)}`, 40, "…")).toBe(`${"word ".repeat(8)}…`);
  });

  it("producers' ordinary dates, hashes and digests print as before; a non-matching field is the placeholder and …", async () => {
    const { cutShaped, DATE_SHAPE, HEX_SHAPE, DIGEST_SHAPE } = await helpers();
    expect(cutShaped("2026-11-02T08:21:00.000Z", 10, DATE_SHAPE)).toBe("2026-11-02");
    expect(cutShaped("2026-11-02T08:21:00.000Z", 16, DATE_SHAPE)).toBe("2026-11-02T08:21");
    expect(cutShaped("0123456789abcdef0123", 12, HEX_SHAPE)).toBe("0123456789ab");
    expect(cutShaped("sha256:0123456789abcdef", 15, DIGEST_SHAPE)).toBe("sha256:01234567");
    expect(cutShaped("tomorrow at noon", 10, DATE_SHAPE)).toBe("[redacted]…");
    expect(cutShaped(CREDENTIAL, 10, DATE_SHAPE)).toBe("[redacted]…");
  });

  it("a registered value that looks like a hash is masked before the shape check", async () => {
    const { cutShaped, HEX_SHAPE } = await helpers();
    process.env.OMEGA_DISPLAY_CUT_HEX_TOKEN = HEX_CREDENTIAL;
    expect(cutShaped(HEX_CREDENTIAL, 16, HEX_SHAPE)).toBe("[redacted]…");
    expect(cutShaped(HEX_CREDENTIAL, 7, HEX_SHAPE)).toBe("[redacted]…");
    expect(cutShaped("0123456789abcdef", 16, HEX_SHAPE)).toBe("0123456789abcdef");
  });
});

describe("the sink groups", () => {
  it("B: hub show prints a registered value in its date, commit or digest field as the placeholder, ordinary ones as before", async () => {
    const read = await import("./hub/registry/read.js");
    process.env.OMEGA_DISPLAY_CUT_HEX_TOKEN = HEX_CREDENTIAL;
    const entry = { name: "demo", kind: "skill", title: "Demo", publisher: { handle: "acme", tier: "community" } };
    const show = (meta: Record<string, unknown>): string => read.renderShow(entry as never, { version: "1.0.0", manifest: {}, digest: "sha256:0123456789abcdef", ...meta } as never, { publisher: "acme", name: "demo", version: "1.0.0" } as never);
    const ordinary = show({ approvedAt: "2026-11-02T08:21:00Z", sourceCommit: "0123456789abcdef" });
    expect(ordinary).toContain("Reviewed by Future AGI · 2026-11-02 · version 1.0.0 · digest sha256:01234567 · from commit 0123456");
    const hostile = show({ approvedAt: HEX_CREDENTIAL, sourceCommit: HEX_CREDENTIAL, digest: `sha256:${HEX_CREDENTIAL}` });
    expect(hostile).not.toContain(HEX_CREDENTIAL.slice(0, 4));
  });

  it("C: a code-worker tool result preview cut inside a registered value keeps none of it; an ordinary one is as before", async () => {
    const results = await import("./code-worker-tool-results.js");
    process.env.OMEGA_DISPLAY_CUT_API_KEY = CREDENTIAL;
    const hostile = results.summarizeCodeWorkerToolResult({ id: "t1", name: "read", ok: true, content: `${"x".repeat(1170)} ${CREDENTIAL} end` } as never);
    expect(JSON.stringify(hostile)).not.toContain("ORCH");
    const content = "y".repeat(1500);
    const ordinary = results.summarizeCodeWorkerToolResult({ id: "t2", name: "read", ok: true, content } as never);
    expect(ordinary.contentPreview).toBe(`${JSON.stringify(content).slice(0, 1200)}\n[omega truncated ${JSON.stringify(content).length - 1200} chars]`);
  });

  it("A: a society recap's failed-member reason cut inside a registered value keeps none of it", async () => {
    const fold = await import("./society/fold-tree.js");
    process.env.OMEGA_DISPLAY_CUT_API_KEY = CREDENTIAL;
    const events = [
      { kind: "plan", nodeId: "root", title: "Root" },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "solver", at: 1 },
      { kind: "agent.end", nodeId: "root", agentId: "a1", ok: false, summary: `failed: ${"z".repeat(60)} ${CREDENTIAL}`, at: 2 }
    ];
    const recap = fold.summarizeSocietyRun(fold.foldSocietyTree(events as never)) ?? "";
    expect(recap).toContain("solver ✗");
    expect(recap).not.toContain("ORCH");
  });
});

describe("r32 pre-commit: surrogate pairs and normalizing producers", () => {
  it("R32-*-SURROGATE-SPLIT: a cut at any position, also between a surrogate pair's halves, leaves no start", async () => {
    const { cutForDisplay } = await helpers();
    const value = "ORCHIDAA\u{1F600}TAILVALUE";
    process.env.OMEGA_DISPLAY_CUT_API_KEY = value;
    const text = `id ${value} tail`;
    for (let max = 1; max < text.length; max += 1) expect(cutForDisplay(text, max), String(max)).not.toContain("ORCH");
  });

  it("R32-*-SURROGATE-SPLIT: a code-worker tool preview cut between the halves keeps none of the start", async () => {
    const results = await import("./code-worker-tool-results.js");
    process.env.OMEGA_DISPLAY_CUT_API_KEY = "ORCHIDAA\u{1F600}TAILVALUE";
    const summary = results.summarizeCodeWorkerToolResult({ id: "t", name: "read", ok: true, content: `${"x".repeat(1190)}ORCHIDAA\u{1F600}TAILVALUE` } as never);
    expect(JSON.stringify(summary)).not.toContain("ORCH");
  });

  it("R32-SEC-NORMALIZATION: a registered value holding a tab is masked before the recap collapses whitespace", async () => {
    const fold = await import("./society/fold-tree.js");
    const value = `ORCHIDAA\t${"Kq7".repeat(40)}`;
    process.env.OMEGA_DISPLAY_CUT_API_KEY = value;
    const events = [
      { kind: "plan", nodeId: "root", title: "Root" },
      { kind: "agent.start", nodeId: "root", agentId: "a1", label: "solver", task: value, at: 1 },
      { kind: "agent.end", nodeId: "root", agentId: "a1", ok: false, summary: `failed on ${value}`, at: 2 },
      { kind: "check", nodeId: "root", verified: false, reason: `could not run ${value}` }
    ];
    const recap = fold.summarizeSocietyRun(fold.foldSocietyTree(events as never)) ?? "";
    expect(recap).toContain("solver ✗");
    expect(recap).not.toContain("ORCH");
  });
});

// Every bare cut (.slice/.substring/.substr from 0, on a line with no ellipsis) in the CLI outside chat/ (the census's
// deterministic rule), classified: not a display cut, CLI-computed text (an NCR row citing its producer), a helper, or
// masked at its sink. A new or unclassified one fails.
const CLASSIFIED: readonly (readonly [string, string, string, number, readonly string[]])[] = [
[
"a2a-command.ts",
"const kind = (separator >= 0 ? parsed.value.slice(0, separator) : parsed.value) as A2AAgentCardTrustProviderRotationAlertSink[\"kind\"];",
"not-display",
1,
[
"BC-001"
]
],
[
"a2a-command.ts",
"headers[entry.slice(0, separator).trim()] = entry.slice(separator + 1).trim();",
"not-display",
1,
[
"BC-004"
]
],
[
"a2a-command.ts",
"id: spec.slice(0, separator),",
"not-display",
1,
[
"BC-003"
]
],
[
"a2a-command.ts",
"kid: spec.slice(0, separator),",
"not-display",
1,
[
"BC-002"
]
],
[
"adapter-manifest-secret-scan.ts",
"return reason === -1 ? finding : finding.slice(0, reason);",
"not-display",
1,
[
"BC-006"
]
],
[
"adapter-manifest-secret-scan.ts",
"const candidate = !isPadding(value) && isAssignmentName(arg.slice(0, equals)) ? value : arg;",
"not-display",
1,
[
"BC-266"
]
],
[
"agent-mailbox-command.ts",
"const role = agentMailboxRoleFromCli(value.slice(0, separator));",
"not-display",
1,
[
"BC-007"
]
],
[
"agent-platform-tools.ts",
"return { note: `web_search: set ${variables.slice(0, -1).join(\", \")} or ${variables[variables.length - 1]} to enable` };",
"not-display",
1,
[
"BC-008"
]
],
[
"bench-official-command.ts",
"counts[entry.slice(0, separator)] = count;",
"not-display",
1,
[
"BC-010"
]
],
[
"bench-official-command.ts",
"env[entry.slice(0, separator)] = entry.slice(separator + 1);",
"not-display",
1,
[
"BC-009"
]
],
[
"bench-official-command.ts",
"return separator <= 0 ? entry : entry.slice(0, separator);",
"not-display",
2,
[
"BC-011",
"BC-012"
]
],
[
"bench-readiness-command.ts",
".slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);",
"not-display",
1,
[
"BC-014"
]
],
[
"bench-readiness-command.ts",
"? `${scoreLoopOut.slice(0, -extension.length)}.top5-priority-plan${extension}`",
"not-display",
1,
[
"BC-013"
]
],
[
"bench-readiness-command.ts",
"? parsed.name.slice(0, -\".official-evidence\".length)",
"not-display",
1,
[
"BC-028"
]
],
[
"bench-readiness-command.ts",
"? parsed.name.slice(0, -\".score-ladder\".length)",
"not-display",
1,
[
"BC-026"
]
],
[
"bench-readiness-command.ts",
"? parsed.name.slice(0, -\".score-loop\".length)",
"not-display",
2,
[
"BC-025",
"BC-027"
]
],
[
"bench-readiness-command.ts",
"const definitions = scoreLoopRunChainDefinitions(plan).slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);",
"not-display",
1,
[
"BC-017"
]
],
[
"bench-readiness-command.ts",
"const selectedDefinitions = definitions.slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);",
"not-display",
3,
[
"BC-015",
"BC-021",
"BC-023"
]
],
[
"bench-readiness-command.ts",
"cycleId: `tb-score-loop-cycle-${fingerprint.slice(0, 16)}`,",
"not-display",
2,
[
"BC-022",
"BC-033"
]
],
[
"bench-readiness-command.ts",
"id: `tb-score-ladder-cycle-run-${fingerprint.slice(0, 16)}`,",
"not-display",
1,
[
"BC-016"
]
],
[
"bench-readiness-command.ts",
"id: `tb-score-loop-cycle-run-${fingerprint.slice(0, 16)}`,",
"not-display",
1,
[
"BC-024"
]
],
[
"bench-readiness-command.ts",
"id: `tb-score-loop-repair-cycle-compare-${fingerprint.slice(0, 16)}`,",
"not-display",
1,
[
"BC-020"
]
],
[
"bench-readiness-command.ts",
"id: `tb-score-loop-repair-cycle-run-${fingerprint.slice(0, 16)}`,",
"not-display",
1,
[
"BC-019"
]
],
[
"bench-readiness-command.ts",
"return path.join(parsed.dir, `${base.slice(0, -\".repair-chain.receipt\".length)}.repair-cycle-run.receipt.json`);",
"not-display",
1,
[
"BC-030"
]
],
[
"bench-readiness-command.ts",
"return path.join(parsed.dir, `${base.slice(0, -\".repair-cycle-run.receipt\".length)}.repair-cycle-compare.receipt.json`);",
"not-display",
1,
[
"BC-032"
]
],
[
"bench-readiness-command.ts",
"return path.join(parsed.dir, `${base.slice(0, -\".score-loop-repair-chain.receipt\".length)}.score-loop-repair-cycle-run.receipt.json`);",
"not-display",
1,
[
"BC-029"
]
],
[
"bench-readiness-command.ts",
"return path.join(parsed.dir, `${base.slice(0, -\".score-loop-repair-cycle-run.receipt\".length)}.score-loop-repair-cycle-compare.receipt.json`);",
"not-display",
1,
[
"BC-031"
]
],
[
"bench-readiness-command.ts",
"stderr += stderrDecoder.write(chunk).slice(0, maxCapturedBytes - stderr.length);",
"helper-at-sink",
1,
[
"BC-035"
]
],
[
"bench-readiness-command.ts",
"stdout += stdoutDecoder.write(chunk).slice(0, maxCapturedBytes - stdout.length);",
"helper-at-sink",
1,
[
"BC-034"
]
],
[
"bench-readiness-command.ts",
"}).slice(0, maxSteps !== undefined && maxSteps > 0 ? maxSteps : undefined);",
"not-display",
1,
[
"BC-018"
]
],
[
"bench-tau-command.ts",
"metadata[entry.slice(0, equals)] = parseMetadataValue(entry.slice(equals + 1));",
"not-display",
1,
[
"BC-037"
]
],
[
"chat-command/tui-routing.ts",
"const flag = token.includes(\"=\") ? token.slice(0, token.indexOf(\"=\")) : token;",
"not-display",
1,
[
"BC-040"
]
],
[
"chat-command/tui-routing.ts",
"const flag = separator < 0 ? token : token.slice(0, separator);",
"not-display",
1,
[
"BC-240"
]
],
[
"chat-recall-strip.ts",
"const tags = record.tags.slice(0, MAX_TAGS).map((t) => `#${t}`);",
"not-display",
1,
[
"BC-042"
]
],
[
"chat-render.ts",
"rest = rest.slice(0, cm.index);",
"not-display",
1,
[
"BC-043"
]
],
[
"chat-why-command.ts",
"`  fp        : ${proposal.fingerprint.slice(0, 16)}`,",
"internal-ncr",
1,
[
"BC-044"
]
],
[
"chat-why-command.ts",
"ctx.write(`  fp      : ${attribution.fingerprint.slice(0, 16)}\\n`);",
"internal-ncr",
1,
[
"BC-045"
]
],
[
"cli-command-help.ts",
"const head = words.slice(0, -1).map((word) => `${escapeRegExp(word)} `).join(\"\");",
"not-display",
1,
[
"BC-046"
]
],
[
"cli-env.ts",
"const name = assignment.slice(0, separator).trim();",
"not-display",
1,
[
"BC-047"
]
],
[
"cli-env.ts",
"return (commentIndex >= 0 ? value.slice(0, commentIndex) : value).trim();",
"not-display",
1,
[
"BC-048"
]
],
[
"cli-env.ts",
"return value.slice(0, index).trimEnd();",
"not-display",
1,
[
"BC-049"
]
],
[
"cli-main.ts",
"const before = args.indexOf(\"--\") === -1 ? args : args.slice(0, args.indexOf(\"--\"));",
"not-display",
1,
[
"BC-058"
]
],
[
"cli-main.ts",
"const head = end === -1 ? args : args.slice(0, end);",
"not-display",
1,
[
"BC-059"
]
],
[
"cli-main.ts",
"const metric = separator > 0 ? entry.slice(0, separator).trim() : \"\";",
"not-display",
1,
[
"BC-054"
]
],
[
"cli-main.ts",
"const name = raw.includes(\"=\") ? raw.slice(0, raw.indexOf(\"=\")) : raw;",
"not-display",
1,
[
"BC-061"
]
],
[
"cli-main.ts",
"const own = args.includes(\"--\") ? args.slice(0, args.indexOf(\"--\")) : args;",
"not-display",
1,
[
"BC-057"
]
],
[
"cli-main.ts",
"const tokens = args.flatMap((arg) => arg.startsWith(\"--\") && arg.includes(\"=\") ? [arg.slice(0, arg.indexOf(\"=\")), arg.slice(arg.indexOf(\"=\") + 1)] : [arg]);",
"not-display",
1,
[
"BC-060"
]
],
[
"cli-main.ts",
"const workerId = value.slice(0, index).trim();",
"not-display",
1,
[
"BC-051"
]
],
[
"cli-main.ts",
"for (const change of diff.changes.slice(0, 20)) {",
"not-display",
1,
[
"BC-050"
]
],
[
"cli-main.ts",
"headers[entry.slice(0, separator).trim()] = entry.slice(separator + 1).trim();",
"not-display",
1,
[
"BC-056"
]
],
[
"cli-subcommand-help.ts",
"const documented = lookup.slice(0, depth);",
"not-display",
1,
[
"BC-064"
]
],
[
"cli-subcommand-help.ts",
"if (paths.has(lookup.slice(0, k).join(\" \"))) {",
"not-display",
1,
[
"BC-063"
]
],
[
"cli-subcommand-help.ts",
"return index === -1 ? args : args.slice(0, index);",
"not-display",
1,
[
"BC-062"
]
],
[
"code-worker-claude-code-route.ts",
"const name = equals === -1 ? token : token.slice(0, equals);",
"not-display",
1,
[
"BC-067"
]
],
[
"code-worker-command.ts",
"return `${value.slice(0, maxChars)}\\n[omega truncated ${value.length - maxChars} chars]`;",
"not-display",
1,
[
"BC-069"
]
],
[
"code-worker-command.ts",
"traceEventKinds: uniqueStrings(input.traceEvents.map((event) => event.kind)).slice(0, 20)",
"not-display",
1,
[
"BC-068"
]
],
[
"code-worker-embodiment.ts",
"const hits = scored.slice(0, k);",
"not-display",
1,
[
"BC-072"
]
],
[
"code-worker-equals-form.ts",
"const index = args.findIndex((arg) => arg.startsWith(\"--\") && arg.indexOf(\"=\") > 2 && !(options.spendReader === true && isSpendValueMember(arg.slice(0, arg.indexOf(\"=\")))));",
"not-display",
1,
[
"BC-073"
]
],
[
"code-worker-patch-capture-persistence.ts",
"for (const file of untracked.slice(0, Math.max(0, maxUntracked))) {",
"not-display",
1,
[
"BC-076"
]
],
[
"code-worker-provider-names.ts",
"`session and runs no model. Give --provider to a subcommand that runs one (${names.slice(0, -1).join(\", \")} or ${names.at(-1)!}), ` +",
"not-display",
1,
[
"BC-080"
]
],
[
"code-worker-provider-names.ts",
"return `omega code-worker takes --provider after a subcommand, so nothing was run. Give one of ${names.slice(0, -1).join(\", \")} or ` +",
"not-display",
1,
[
"BC-079"
]
],
[
"code-worker-refusal-names.ts",
"if (token.charAt(end) !== \"-\" && names.has(token.slice(0, end))) return token.slice(0, end);",
"not-display",
1,
[
"BC-081"
]
],
[
"code-worker-repl-command.ts",
"const line = buffer.slice(0, newlineIndex).replace(/\\r$/, \"\");",
"not-display",
1,
[
"BC-082"
]
],
[
"code-worker-repl-command.ts",
"shown.push(cut === undefined || cut === current.length ? current : `${current.slice(0, cut)}\"`);",
"not-display",
1,
[
"BC-084"
]
],
[
"code-worker-spend-argv.ts",
"const flag = separator === -1 ? token : token.slice(0, separator);",
"not-display",
1,
[
"BC-085"
]
],
[
"connect/models-dev.ts",
"const ids = Object.keys(models).sort().slice(0, VENDOR_MODEL_CAP);",
"not-display",
1,
[
"BC-088"
]
],
[
"connect/model-list-refresh.ts",
"const shown = names.slice(0, NAMED_ADDED).join(\", \");",
"not-display",
1,
[
"BC-351"
]
],
[
"connect/models-dev.ts",
"out[vendor] = clean.slice(0, VENDOR_MODEL_CAP);",
"not-display",
1,
[
"BC-352"
]
],
[
"connect/vendor-argument.ts",
"return names.length <= 1 ? names.join(\"\") : `${names.slice(0, -1).join(\", \")} and ${names.at(-1)!}`;",
"not-display",
1,
[
"BC-090"
]
],
[
"delegated-work-adapter-command.ts",
"env[entry.slice(0, separator)] = entry.slice(separator + 1);",
"not-display",
1,
[
"BC-091"
]
],
[
"delegated-work-admission-routing.ts",
"const workerId = value.slice(0, index).trim();",
"not-display",
1,
[
"BC-092"
]
],
[
"delegated-work-mailbox-events.ts",
"const line = buffers[source].slice(0, newlineIndex).replace(/\\r$/, \"\");",
"not-display",
1,
[
"BC-093"
]
],
[
"delegated-work-receipt-command.ts",
"const rawKind = value.slice(0, separator).trim().replace(/-/g, \"_\") as T;",
"not-display",
1,
[
"BC-094"
]
],
[
"delegated-work-run-command.ts",
"env[entry.slice(0, separator)] = entry.slice(separator + 1);",
"not-display",
1,
[
"BC-096"
]
],
[
"delegated-work-runtime-mesh-command.ts",
"const workerId = value.slice(0, index).trim();",
"not-display",
1,
[
"BC-097"
]
],
[
"deploy-command.ts",
"const name = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-098"
]
],
[
"deploy-command.ts",
"env[envName(value.slice(0, at))] = value.slice(at + 1);",
"not-display",
1,
[
"BC-100"
]
],
[
"deploy-control-plane-token.ts",
"const host = base.pathname === \"/\" || base.pathname === \"\" ? base.host : `${base.host}_${createHash(\"sha256\").update(base.pathname).digest(\"hex\").slice(0, 16)}`;",
"not-display",
1,
[
"BC-101"
]
],
[
"deploy-control-plane.ts",
"`Deploying ${name} to ${parsed.controlPlane} (${bundle.files.length} files, sha256 ${bundle.sha256.slice(0, 12)})`,",
"internal-ncr",
1,
[
"BC-102"
]
],
[
"deployment-command.ts",
"return slug ? `deployment-${slug.slice(0, 64)}` : \"deployment-target\";",
"not-display",
1,
[
"BC-103"
]
],
[
"dev/dev-command.ts",
"const name = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-104"
]
],
[
"dev/dev-models.ts",
"const prefix = spec.slice(0, at).toLowerCase();",
"not-display",
1,
[
"BC-105"
]
],
[
"dispatch-reference-coverage.ts",
"const parentOfParent = words.slice(0, -1).join(\" \");",
"not-display",
1,
[
"BC-106"
]
],
[
"display-cut.ts",
"const shown = maskCutText(value.slice(0, max));",
"helper-internal",
1,
[]
],
[
"doctor/checks.ts",
"const detail = missing.slice(0, 3).map((e) => `\"${e.name}\": command \"${e.command}\" not found on PATH`).join(\" · \");",
"not-display",
1,
[
"BC-107"
]
],
[
"durable-task-command.ts",
"metadata[assignment.slice(0, splitAt)] = assignment.slice(splitAt + 1);",
"not-display",
1,
[
"BC-108"
]
],
[
"environment-variable-name.ts",
"return maskCutText(text.slice(0, cut));",
"helper-internal",
1,
[]
],
["environment-variable-name.ts", "return maskCutText(text.slice(0, end));", "helper-internal", 1, []],
["output-mask-stream.ts", "if (spelling.endsWith(placeholder.slice(0, length)) || spelling.startsWith(placeholder.slice(placeholder.length - length))) return true;", "not-display", 1, []],
[
"family-help-coverage.ts",
"const parent = parts.slice(0, -1);",
"not-display",
1,
[
"BC-110"
]
],
[
"family-help-coverage.ts",
"for (let depth = 1; depth <= words.length; depth += 1) paths.add(words.slice(0, depth).join(\" \"));",
"not-display",
1,
[
"BC-109"
]
],
[
"first-run-command.ts",
"const parts = paths.map((item) => splitLiteral(normalizeManifestPath(item), \"/\").slice(0, -1));",
"not-display",
1,
[
"BC-111"
]
],
[
"first-run-command.ts",
"return parts[0]?.slice(0, cursor).join(\"/\") ?? \"\";",
"not-display",
1,
[
"BC-112"
]
],
[
"framework-command.ts",
"const parts = paths.map((item) => normalizeManifestPath(item).split(\"/\").slice(0, -1));",
"not-display",
1,
[
"BC-113"
]
],
[
"framework-command.ts",
"return parts[0]?.slice(0, cursor).join(\"/\") ?? \"\";",
"not-display",
1,
[
"BC-114"
]
],
[
"gaia-command.ts",
"const key = line.slice(0, eq).trim();",
"not-display",
1,
[
"BC-115"
]
],
[
"gaia-command.ts",
"if (max !== undefined) tasks = tasks.slice(0, max);",
"not-display",
1,
[
"BC-116"
]
],
[
"gateway/gateway-sessions.ts",
"const digest = createHash(\"sha256\").update(buildSessionKey(source)).digest(\"hex\").slice(0, 12);",
"not-display",
1,
[
"BC-265"
]
],
[
"gateway/gateway-turn-policy.ts",
"const digest = createHash(\"sha256\").update(JSON.stringify([platform, userId])).digest(\"hex\").slice(0, 8);",
"not-display",
1,
[
"BC-266"
]
],
[
"gateway/gateway-turn-policy.ts",
"const workspace = createHash(\"sha256\").update(path.resolve(workspaceRoot)).digest(\"hex\").slice(0, 8);",
"not-display",
1,
[
"BC-266"
]
],
[
"help-option-sources.ts",
"text = text.slice(0, from) + text.slice(index + 1);",
"not-display",
1,
[
"BC-117"
]
],
[
"help-public.ts",
"const usage = gap === null ? body : body.slice(0, gap.index);",
"not-display",
1,
[
"BC-118"
]
],
[
"hub/hub-add.ts",
"const packageOf = (specifier: string) => specifier.split(\"/\").slice(0, 2).join(\"/\");",
"not-display",
1,
[
"BC-119"
]
],
[
"hub/hub-check.ts",
"if (err >= 0) return all.slice(bad, Math.min(all.length, err + lines)).slice(0, lines + 5).join(\"\\n\");",
"not-display",
1,
[
"BC-120"
]
],
[
"hub/hub-command.ts",
"const [name, inline] = raw.includes(\"=\") ? [raw.slice(0, raw.indexOf(\"=\")), raw.slice(raw.indexOf(\"=\") + 1)] : [raw, undefined];",
"not-display",
1,
[
"BC-122"
]
],
[
"hub/hub-command.ts",
"const own = dash < 0 ? args : args.slice(0, dash);",
"not-display",
1,
[
"BC-121"
]
],
[
"hub/hub-registry-command.ts",
"const own = rest.includes(\"--\") ? rest.slice(0, rest.indexOf(\"--\")) : rest;",
"not-display",
1,
[
"BC-124"
]
],
[
"hub/hub-source.ts",
"const length = Number(text.slice(0, space));",
"not-display",
1,
[
"BC-125"
]
],
[
"hub/hub-source.ts",
"if (equals > 0) out[record.slice(0, equals)] = record.slice(equals + 1);",
"not-display",
1,
[
"BC-126"
]
],
[
"hub/registry/registry-test-server.ts",
"return { body, etag: `\"${createHash(\"sha256\").update(body).digest(\"hex\").slice(0, 32)}\"` };",
"not-display",
1,
[
"BC-138"
]
],
[
"identifiers.ts",
"const digest = createHash(\"sha256\").update(value).digest(\"hex\").slice(0, 12);",
"not-display",
1,
[
"BC-142"
]
],
[
"identifiers.ts",
"return `${prefix.slice(0, prefixLength)}${separator}${suffix}`;",
"not-display",
1,
[
"BC-141"
]
],
[
"identifiers.ts",
"return `${value.slice(0, maxLength - digest.length - 1)}-${digest}`;",
"not-display",
1,
[
"BC-143"
]
],
[
"import/local-agent-scan.ts",
"warnings: [`scan failed: ${message.slice(0, 120)}`]",
"not-display",
1,
[
"BC-144"
]
],
[
"import/toml-scan.ts",
"const parent = ensureTable(table, keys.slice(0, -1));",
"not-display",
1,
[
"BC-146"
]
],
[
"import/toml-scan.ts",
"const parentKeys = keys.slice(0, -1);",
"not-display",
1,
[
"BC-145"
]
],
[
"init-command.ts",
"const frameworkCases = smokeEval.cases.slice(0, 4).map((evalCase) => ({",
"not-display",
1,
[
"BC-147"
]
],
[
"init-command.ts",
"const option = equals === -1 ? item : item.slice(0, equals);",
"not-display",
1,
[
"BC-149"
]
],
[
"init-command.ts",
"return sanitizeId(value).replace(/^-+/, \"\").slice(0, 214) || \"omega-agent\";",
"not-display",
1,
[
"BC-148"
]
],
[
"learning-command.ts",
"const limitedEvents = maxEvents !== undefined ? events.slice(0, maxEvents) : events;",
"not-display",
1,
[
"BC-150"
]
],
[
"mcp-command.ts",
": { pre: args.slice(0, at), post: args.slice(at + 1) };",
"not-display",
1,
[
"BC-152"
]
],
[
"mcp-command.ts",
"const jsonStr = (flagAt === -1 ? tail : tail.slice(0, flagAt)).join(\" \");",
"not-display",
1,
[
"BC-151"
]
],
[
"mcp-command.ts",
"if (eq > 0) out[args[i + 1]!.slice(0, eq)] = args[i + 1]!.slice(eq + 1);",
"not-display",
1,
[
"BC-153"
]
],
[
"memory-repair-tenant-ids-command.ts",
"const left = eq === -1 ? \"\" : value.slice(0, eq);",
"not-display",
1,
[
"BC-154"
]
],
[
"memory-repair-tenant-ids-command.ts",
"return [left.slice(0, dot), left.slice(dot + 1), value.slice(eq + 1)];",
"not-display",
1,
[
"BC-155"
]
],
[
"model-catalog-list.ts",
"const shown = grep !== undefined || providerFilter !== undefined ? provider.modelIds : provider.modelIds.slice(0, 8);",
"not-display",
1,
[
"BC-156"
]
],
[
"os-command.ts",
"const shown = bindings.slice(0, limit);",
"not-display",
3,
[
"BC-159",
"BC-160",
"BC-167"
]
],
[
"os-command.ts",
"const shown = channels.slice(0, limit);",
"not-display",
1,
[
"BC-161"
]
],
[
"os-command.ts",
"const shown = connectors.slice(0, limit);",
"not-display",
1,
[
"BC-157"
]
],
[
"os-command.ts",
"const shown = deliveries.slice(0, limit);",
"not-display",
1,
[
"BC-164"
]
],
[
"os-command.ts",
"const shown = items.slice(0, limit);",
"not-display",
1,
[
"BC-162"
]
],
[
"os-command.ts",
"const shown = replays.slice(0, limit);",
"not-display",
1,
[
"BC-166"
]
],
[
"os-command.ts",
"const shown = schemas.slice(0, limit);",
"not-display",
1,
[
"BC-165"
]
],
[
"os-command.ts",
"const shown = subscriptions.slice(0, limit);",
"not-display",
1,
[
"BC-163"
]
],
[
"os-command.ts",
"const shown = tools.slice(0, limit);",
"not-display",
2,
[
"BC-158",
"BC-168"
]
],
[
"os-command.ts",
"const shown = trail.slice(0, limit);",
"not-display",
1,
[
"BC-169"
]
],
[
"os-command.ts",
"const shown = values.slice(0, limit).map((value) => inlineText(value)).join(\", \");",
"not-display",
1,
[
"BC-170"
]
],
[
"output-mask-stream.ts",
"const ranges = this.failClosed ? mergeRanges(this.ranges, candidateRuns(text.slice(0, cut)).filter(([, end]) => end > from)) : this.ranges;",
"not-display",
1,
[
"BC-173"
]
],
[
"output-mask-stream.ts",
"return maskCandidateRuns(out.slice(0, outside), this.sources.placeholder) + this.sources.placeholder;",
"masker-internal",
1,
[
"BC-174"
]
],
[
"output-mask-stream.ts",
"this.primeWith(start.slice(0, consumedBefore));",
"not-display",
2,
[
"BC-171",
"BC-172"
]
],
[
"permission-watch.ts",
"const field = separator === -1 ? line : line.slice(0, separator);",
"not-display",
1,
[
"BC-176"
]
],
[
"permission-watch.ts",
"const frame = this.buffer.slice(0, boundary);",
"not-display",
1,
[
"BC-175"
]
],
[
"plugin-command.ts",
"out(`  integrity: sha256:${integrity.fingerprint.slice(0, 16)} over ${integrity.files.length} file(s)${dependencyWords(integrity)}\\n`);",
"internal-ncr",
1,
[
"BC-177"
]
],
[
"plugin-command.ts",
"return { id: plugin.id, status: \"ok\" as const, detail: `sha256:${plugin.integrity.fingerprint.slice(0, 16)}` };",
"internal-ncr",
1,
[
"BC-180"
]
],
[
"prompt-command.ts",
"return index === -1 ? [value, undefined] : [value.slice(0, index), value.slice(index + separator.length)];",
"not-display",
1,
[
"BC-181"
]
],
[
"prototype-command.ts",
"return value.slice(0, -suffix.length).replace(/\\/+$/, \"\");",
"not-display",
1,
[
"BC-182"
]
],
[
"provider-name-refusal.ts",
"return scored.sort((a, b) => a.distance - b.distance || a.order - b.order).slice(0, max).map((item) => item.name);",
"not-display",
1,
[
"BC-183"
]
],
[
"providers/account.ts",
": createHash(\"sha256\").update(`${providerId}\\u0000${seed}`).digest(\"hex\").slice(0, 8);",
"not-display",
1,
[
"BC-184"
]
],
[
"providers/catalog-registry.ts",
"const dated = options.dated ?? new Date(cached.fetchedAt).toISOString().slice(0, 10);",
"internal-ncr",
1,
[
"BC-185"
]
],
[
"providers/providers-command.ts",
"const shown = models.slice(0, 6).join(\", \");",
"not-display",
1,
[
"BC-186"
]
],
[
"release-command.ts",
"const rawKind = separator >= 0 ? value.slice(0, separator) : value;",
"not-display",
1,
[
"BC-188"
]
],
[
"release-command.ts",
"return slug ? `deployment-${slug.slice(0, 64)}` : \"deployment-target\";",
"not-display",
1,
[
"BC-187"
]
],
[
"runtime-adapter-command.ts",
"headers[value.slice(0, separator).trim().toLowerCase()] = value.slice(separator + 1).trim();",
"not-display",
1,
[
"BC-190"
]
],
[
"runtime-adapter-command.ts",
"headers[value.slice(0, separator).trim()] = value.slice(separator + 1).trim();",
"not-display",
1,
[
"BC-189"
]
],
[
"serve-command.ts",
"const name = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-191"
]
],
[
"serve-token-command.ts",
"const name = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-262"
]
],
[
"society-command.ts",
"const flag = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-192"
]
],
[
"society-run-command.ts",
"const vendor = (colon < 0 ? spec : spec.slice(0, colon)).trim();",
"not-display",
1,
[
"BC-193"
]
],
[
"society/brain-store.ts",
").slice(0, 12);",
"not-display",
1,
[
"BC-195"
]
],
[
"society/elastic-turn.ts",
"const subtasks = parseUnits(text).slice(0, cap); plan.why = splitByParts ? elasticPlanWhy(text) : undefined;",
"not-display",
1,
[
"BC-197"
]
],
[
"society/execution-diagnostics.ts",
"const criteria = value.criteria.slice(0, Math.max(0, MAX_CRITERIA - criterionCount)).map((row) => {",
"not-display",
1,
[
"BC-203"
]
],
[
"society/execution-diagnostics.ts",
"const members = value.members.slice(0, Math.max(0, MAX_MEMBERS - memberCount));",
"not-display",
1,
[
"BC-202"
]
],
[
"society/execution-diagnostics.ts",
"const members: JsonObject[] = lanes.slice(0, MAX_MEMBERS).filter((lane) => MEMBER_STATES.has(lane.state)).map((lane) => ({",
"not-display",
1,
[
"BC-199"
]
],
[
"society/execution-diagnostics.ts",
"const retained = evidence.slice(0, Math.max(0, MAX_REFS - refCount));",
"not-display",
1,
[
"BC-204"
]
],
[
"society/execution-diagnostics.ts",
"dependsOn: lane.dependsOn.slice(0, MAX_DEPENDENCIES).map(id), omittedDependencies: Math.max(0, lane.dependsOn.length - MAX_DEPENDENCIES),",
"not-display",
1,
[
"BC-200"
]
],
[
"society/execution-diagnostics.ts",
"for (const receipt of receipts.slice(0, MAX_CRITERIA)) {",
"not-display",
1,
[
"BC-201"
]
],
[
"society/execution-verifier-opt-in.ts",
"const kernelDenied = `the home folders ${homes.slice(0, -1).join(\", \")} and ${homes[homes.length - 1] ?? \"\"}`;",
"not-display",
1,
[
"BC-205"
]
],
[
"society/fold-tree.ts",
"for (const m of delivered.slice(0, RECAP_MESH_MAX)) {",
"not-display",
1,
[
"BC-209"
]
],
[
"society/read-only-team-floor.ts",
"if (backtick !== null && !question && !INTERROGATIVE.test(clause.slice(0, backtick.index))) {",
"not-display",
1,
[
"BC-211"
]
],
[
"society/roster.ts",
".slice(0, MAX_ROSTER);",
"not-display",
1,
[
"BC-213"
]
],
[
"society/roster.ts",
"return { base: insight.slice(0, at).trim(), roster: insight.slice(at + marker.length).trim(), verified };",
"not-display",
1,
[
"BC-212"
]
],
[
"society/run-society.ts",
".slice(0, input.maxTeams);",
"not-display",
1,
[
"BC-214"
]
],
[
"society/run-society.ts",
"const candidates = opts.budget?.maxAgents !== undefined ? seededCandidates.slice(0, cap.maxAgents) : seededCandidates;",
"not-display",
1,
[
"BC-217"
]
],
[
"society/run-society.ts",
"const roles = opts.budget?.maxAgents !== undefined ? seedRoles.slice(0, cap.maxAgents) : seedRoles;",
"not-display",
1,
[
"BC-216"
]
],
[
"society/run-society.ts",
"const listed = uncovered.slice(0, 5).map((child) =>",
"not-display",
1,
[
"BC-243"
]
],
[
"society/run-society.ts",
"successCriteria: [goal.slice(0, 120)],",
"not-display",
1,
[
"BC-215"
]
],
[
"society/society-turn.ts",
"`Specialist rosters that handled similar requests before (reuse the roster if it fits): ${softRosters.slice(0, 3).join(\"  |  \")}`",
"not-display",
1,
[
"BC-224"
]
],
[
"society/society-turn.ts",
"`Specialist rosters that produced an execution-verified result before (prefer these): ${verifiedRosters.slice(0, 3).join(\"  |  \")}`",
"not-display",
1,
[
"BC-223"
]
],
[
"society/society-turn.ts",
"for (const dec of recall.decompositions.slice(0, 2)) {",
"not-display",
1,
[
"BC-221"
]
],
[
"society/society-turn.ts",
"for (const insight of recall.insights.slice(0, 5)) {",
"not-display",
1,
[
"BC-218"
]
],
[
"society/society-turn.ts",
"for (const sol of recall.verifiedSolutions.slice(0, 3)) {",
"not-display",
1,
[
"BC-219"
]
],
[
"society/society-turn.ts",
"lines.push(`- forged tools available: ${recall.toolNames.slice(0, 10).join(\", \")}`);",
"not-display",
1,
[
"BC-222"
]
],
[
"strict-flags.ts",
"const flag = equals > 0 ? token.slice(0, equals) : token;",
"not-display",
1,
[
"BC-226"
]
],
[
"subagent-command.ts",
"env[entry.slice(0, separator)] = entry.slice(separator + 1);",
"not-display",
1,
[
"BC-227"
]
],
[
"unrecognised-option.ts",
"const name = token.startsWith(\"--\") && equals > 2 ? token.slice(0, equals) : undefined;",
"not-display",
1,
[
"BC-228"
]
],
[
"update/checkout-in-the-way.ts",
"const parent = slash === -1 ? \"\" : relative.slice(0, slash);",
"not-display",
1,
[
"BC-230"
]
],
[
"update/checkout-in-the-way.ts",
"const relative = parts.slice(0, depth).join(\"/\");",
"not-display",
1,
[
"BC-229"
]
],
[
"update/checkout-rollback.ts",
"const shown = outcome.paths.slice(0, MAX_PATHS_SHOWN).map((entry) => (ignored.has(entry) ? `${entry} (ignored by git)` : entry));",
"not-display",
1,
[
"BC-232"
]
],
[
"web-command.ts",
".slice(0, 20);",
"not-display",
1,
[
"BC-235"
]
],
[
"web-command.ts",
"const cases = ta.value.split(\"\\\\n\").map(function(line){ const i = line.indexOf(\"::\"); return i < 0 ? { input: line.trim(), expectContains: \"\" } : { input: line.slice(0, i).trim(), expectContains: line.slice(i + 2).trim() }; }).filter(function(c){ return c.input.length; });",
"not-display",
1,
[
"BC-238"
]
],
[
"web-command.ts",
"const frame = buf.slice(0, nl); buf = buf.slice(nl + 2);",
"not-display",
1,
[
"BC-237"
]
],
[
"web-command.ts",
"if (at > 0 && part.slice(0, at).trim() === cookieName) return part.slice(at + 1).trim();",
"not-display",
1,
[
"BC-265"
]
]
,[
"capability-packs-command.ts",
"return { value: next.slice(0, limit), truncated: true }; // the raw capture, capped at its original extent; masked once at finish (maskCapturedCut), never re-opened by a shorter masked rendering (review R32S10-SEC-CAPTURE-REOPENS-AFTER-REDACTION-SHRINKS-ITS-BUFFER)",
"helper-at-sink",
1,
[
"BC-R10-1"
]
]
,[
"bench-readiness-command.ts",
"const endedAtMs = Date.now(); if (stdout.length < maxCapturedBytes) stdout += stdoutDecoder.end().slice(0, maxCapturedBytes - stdout.length); if (stderr.length < maxCapturedBytes) stderr += stderrDecoder.end().slice(0, maxCapturedBytes - stderr.length); // decoders ended once (review R32S10-OPS-CAPTURE-DECODERS-ARE-NOT-ENDED)",
"helper-at-sink",
1,
[
"BC-R10-2"
]
],
[
"deploy-legacy-token.ts",
"`${base.host}_${createHash(\"sha256\").update(base.pathname).digest(\"hex\").slice(0, 16)}`;",
"not-display",
1,
[
"BC-241"
]
],
[
"deploy-legacy-token.ts",
"const host = base.pathname === \"/\" || base.pathname === \"\" ? base.host : `${base.host}_${createHash(\"sha256\").update(base.pathname).digest(\"hex\").slice(0, 16)}`;",
"not-display",
1,
[
"BC-242"
]
],
[
"deploy-revisions.ts",
"if (item.bundle !== null) parts.push(`sha256 ${item.bundle.sha256.slice(0, 12)}`);",
"internal-ncr",
1,
[
"BC-243"
]
],
[
"deploy-cron.ts",
"const name = arg.startsWith(\"--\") && equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-244"
]
],
[
"deploy-metrics.ts",
"const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));",
"not-display",
1,
[
"BC-245"
]
],
[
"export-command.ts",
"const id = regExpReplace(regExpReplace(a.name.toLowerCase(), /[^a-z0-9]+/gu, \"-\"), /^-|-$/gu, \"\").slice(0, 60) || \"agent\";",
"not-display",
1,
[
"BC-246"
]
],
[
"deploy-data.ts",
"const flag = equals > 0 ? arg.slice(0, equals) : arg;",
"not-display",
1,
[
"BC-247"
]
],
[
"deploy-github.ts",
"const arg = args[index]!, equals = arg.indexOf(\"=\"), key = equals < 0 ? arg : arg.substring(0, equals), boolean = [\"--json\", \"--yes\", \"--no-previews\"].includes(key);",
"not-display",
1,
[
"BC-248"
]
],
[
"deploy-targets.ts",
"const arg = args[i]!, equal = arg.indexOf(\"=\"), key = equal < 0 ? arg : arg.slice(0, equal);",
"not-display",
1,
[
"BC-249"
]
],
[
"trace-command.ts",
"const shown = events.slice(0, 500);",
"not-display",
1,
[
"BC-250"
]
],
[
"dev/dev-tunnel.ts",
"const name = host.substring(0, host.length - suffix.length);",
"not-display",
1,
[
"BC-251"
]
],
[
"deploy-logs.ts",
"lastDay.setUTCFullYear(Number(value.substring(0, 4)), Number(value.substring(5, 7)), 0);",
"not-display",
1,
[
"BC-252"
]
],
[
"evaluators-command.ts",
"const name = file.substring(0, file.length - 5);",
"not-display",
1,
[
"BC-253"
]
],
[
"profiles-command.ts",
"const equals = arg.indexOf(\"=\"), flag = equals < 0 ? arg : arg.slice(0, equals);",
"not-display",
1,
[
"BC-254"
]
],
[
"profiles-command.ts",
"const profiles = records.slice(0, LIST_LIMIT).map((record) => profileView(record, requester));",
"not-display",
1,
[
"BC-255"
]
],
[
"runs-remote.ts",
"const shown = rows.slice(0, limit === undefined ? MAX_ROWS : Number(limit));",
"not-display",
1,
[
"BC-256"
]
],
[
"runs-remote.ts",
"if (path.endsWith(\"/studio/v1\")) path = path.slice(0, -\"/studio/v1\".length);",
"not-display",
1,
[
"BC-257"
]
],
// runs-remote.ts:853: packages/cli/src/runs-remote.ts:853 slices the array `shown` of run row objects to 50 before they are rendered; whole rows are kept and no text is cut, and the empty-list message masks raw whole through human (cutForDisplay over maskForDisplay, packages/cli/src/runs-remote.ts:481) (62f65f0b).
[
"runs-remote.ts",
"const printed = shown.slice(0, 50);",
"not-display",
1,
[
"BC-258"
]
],
[
"runs-stream.ts",
"const name = colon < 0 ? line : line.slice(0, colon);",
"not-display",
1,
[
"BC-263"
]
],
[
"studio-read-remote.ts",
"const delimiter = args.indexOf(\"--\"), optionArgs = delimiter < 0 ? args : args.slice(0, delimiter);",
"not-display",
1,
[
"BC-259"
]
],
[
"studio-read-remote.ts",
"if (base.endsWith(\"/studio/v1\")) base = base.slice(0, -\"/studio/v1\".length);",
"not-display",
1,
[
"BC-260"
]
],
[
"threads-command.ts",
"const delimiter = args.indexOf(\"--\"), optionArgs = delimiter < 0 ? args : args.slice(0, delimiter);",
"not-display",
1,
[
"BC-261"
]
],
[
"trace-remote.ts",
"const ids = rows.slice(0, 5).map((row) => field(row, \"id\") as string);",
"not-display",
1,
[
"BC-264"
]
],
// cli-main.ts:10885: an array slice: the run's argument tokens before "--", only searched with includes for --events, --json and --durable (cli-main.ts:10886); no text is cut or shown.
["cli-main.ts", "const cut = tokens.indexOf(\"--\"), runTokens = cut === -1 ? tokens : tokens.slice(0, cut);", "not-display", 1, ["BC-293"]],
// connect/token-error-body.ts:151: a start of a request secret's spelling, only compared with endsWith in the screen's withhold check (connect/token-error-body.ts:152); never shown.
["connect/token-error-body.ts", "const start = folded.slice(0, length);", "not-display", 1, ["BC-269"]],
// deploy-command.ts:658: an array slice: the first five container names from the teardown report, each whole; no text is cut (lines masked by output.text at deploy-command.ts:559).
["deploy-command.ts", "`${items.length} removed (${items.slice(0, 5).join(\", \")}${items.length > 5 ? ` and ${items.length - 5} more` : \"\"})`;", "not-display", 1, ["BC-270"]],
// deploy-command.ts:659: a short id of a removed untagged docker image: a sha256 hex digest validated by the local docker teardown (packages/agent-server/src/deploy/local-docker-ops.ts:189, returned as untaggedImages at :984), never free text.
["deploy-command.ts", "const untagged = report.untaggedImages.map((id) => id.replace(/^sha256:/, \"\").slice(0, 12));", "internal-ncr", 1, ["BC-271"]],
// deploy-command.ts:695: a short id of an untagged docker image in the teardown preview: a sha256 hex digest the local docker inventory validates before it keeps the image (packages/agent-server/src/deploy/local-docker-ops.ts:191, kept at :202, returned as untaggedImageIds at :990), not free text; the preview lines are masked by output.text and printed (deploy-command.ts:569) or thrown as the refusal printed at :679 (deploy-command.ts:567).
["deploy-command.ts", ".slice(0, 12),", "internal-ncr", 1, ["BC-294"]],
// deploy-env.ts:360: an array slice: every name of notSet but the last, joined whole for a name list; no text is cut.
["deploy-env.ts", "const names = notSet.length === 1 ? `${notSet[0]} is` : `${notSet.slice(0, -1).join(\", \")} and ${notSet.at(-1)} are`;", "not-display", 1, ["BC-272"]],
// deploy-release.ts:169: an array slice: every printable secret name to export but the last (mayBePrinted, deploy-release.ts:167), joined whole for a name list; no text is cut.
["deploy-release.ts", "const words = (keys: readonly string[]) => keys.length === 1 ? keys[0]! : `${keys.slice(0, -1).join(\", \")} and ${keys.at(-1)!}`;", "not-display", 1, ["BC-296"]],
// deploy-release.ts:180: an array slice: every printable left-out secret name but the last (step.names, from deploy-release.ts:167), joined whole for a name list; no text is cut.
["deploy-release.ts", "const list = step.names.length === 1 ? step.names[0]! : `${step.names.slice(0, -1).join(\", \")} and ${step.names.at(-1)!}`;", "not-display", 1, ["BC-297"]],
// event-stream.ts:154: the model.delta text before the safe cut, only matched for a trailing partial private key BEGIN header that moves the cut back (event-stream.ts:155); not shown.
["event-stream.ts", "const header = regExpExec(/-----BEGIN [A-Z ]*$/, text.slice(0, safe));", "not-display", 1, ["BC-298"]],
// init-wording.ts:77: the option name of a --opt=value argument for the init re-run line, compared with the listed option sets (init-wording.ts:78, :79 and :85): the argument is left out whole (:78, :85), kept as the original item (:80), or rejoined with its value as the whole argument (:86), so the name is not shown cut.
["init-wording.ts", "const option = equals === -1 ? item : item.slice(0, equals);", "not-display", 1, ["BC-299"]],
// init-wording.ts:397: wraps a description from the CLI's literal INIT_HELP_OPTIONS table (init-wording.ts:360) at a space for omega init --help; the words after the break print on the next lines (init-wording.ts:398 and :400; the space becomes the line break), so no word is dropped.
["init-wording.ts", "lines.push(`${indent}${rest.slice(0, cut)}`);", "internal-ncr", 1, ["BC-300"]],
// init-wording.ts:419: wraps the CLI's literal INIT_HELP_REQUIREMENT (init-wording.ts:406) at a space for omega init --help; the words after the break print on the next lines (init-wording.ts:420 and :422; the space becomes the line break), so no word is dropped.
["init-wording.ts", "lines.push(`  ${rest.slice(0, cut)}`);", "internal-ncr", 1, ["BC-301"]],
// instruction-files.ts:328: caps an instruction file's text at its per-file or remaining total cap (8,000 and 24,000 characters by default, both configurable) and marks the receipt truncated; the capped text is the receipt's content, which goes only to the model prompt (projectInstructionSystemText, chat/project-instructions.ts:159-178), and what /instructions prints is the receipt's preview (chat/project-instructions.ts:117, previewInstruction at :279-284, inside chat/, outside this census), so the cap is not a display cut.
["instruction-files.ts", "if (text.length > cap) { text = text.slice(0, cap).trimEnd(); truncated = true; }", "not-display", 1, ["BC-304"]],
// model-network-error.ts:101: an array slice: every proxy variable name but the last, joined whole for a name list; no text is cut.
["model-network-error.ts", "return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(\", \")} and ${names.at(-1)}`;", "not-display", 1, ["BC-275"]],
// model-network-error.ts:344: capUtf8's measuring loop: the slice is only encoded to count its bytes; the cut that is shown is the return at model-network-error.ts:349.
["model-network-error.ts", "while (end > 0 && encoder.encode(text.slice(0, end)).byteLength > limit) end -= 1;", "not-display", 1, ["BC-276"]],
// model-network-error.ts:369: an array slice of stack frames for --debug, each frame whole; no text is cut.
["model-network-error.ts", "const shown = user > 0 ? [frames[0]!, frames[user]!] : frames.slice(0, user === 0 ? 2 : SHOWN_FRAMES);", "not-display", 1, ["BC-277"]],
// patch-capture-snapshot.ts:124: an array slice of edit-script operations, only counted for a hunk header; never shown.
["patch-capture-snapshot.ts", "const oldBefore = script.slice(0, first).filter(([kind]) => kind !== \"+\").length;", "not-display", 1, ["BC-278"]],
// patch-capture-snapshot.ts:125: an array slice of edit-script operations, only counted for a hunk header; never shown.
["patch-capture-snapshot.ts", "const newBefore = script.slice(0, first).filter(([kind]) => kind !== \"-\").length;", "not-display", 1, ["BC-279"]],
// providers/live-key-check.ts:105: the read cap of a refused key check's body: the capped text is only JSON-parsed (vendorReplyReason, model-network-error.ts:225-227), and a body cut inside any JSON string does not parse, so no part of the cut text is shown.
["providers/live-key-check.ts", "return (await response.text()).slice(0, REPLY_LIMIT);", "not-display", 1, ["BC-280"]],
// runs-stats.ts:104: the date of a CLI-computed ISO timestamp (new Date(ms).toISOString() on the same line, runs-stats.ts:104), never free text.
["runs-stats.ts", "const minuteOf = (ms: number): string => { const iso = new Date(ms).toISOString(); return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`; };", "internal-ncr", 1, ["BC-281"]],
// runs-stats.ts:108: the dates of two CLI-computed minutes (minuteOf, runs-stats.ts:104), only compared; what is shown is end.slice(11) or end whole.
["runs-stats.ts", "return `${start} to ${end.slice(0, 10) === start.slice(0, 10) ? end.slice(11) : end}`;", "not-display", 1, ["BC-282"]],
// runs-stats.ts:214: an array slice: every value-gate flag name but the last, joined whole for a name list; no text is cut.
["runs-stats.ts", ": `; ${valueFlags.length === 1 ? valueFlags[0]! : `${valueFlags.slice(0, -1).join(\", \")} and ${valueFlags[valueFlags.length - 1]!}`} ${valueFlags.length === 1 ? \"was\" : \"were\"} not evaluated`;", "not-display", 1, ["BC-283"]],
// subagent-command.ts:297: an option name parsed from --flag=value, shown only when it is one of the fixed flag names (subagent-command.ts:298); not a display cut.
["subagent-command.ts", "const flag = arg.slice(0, arg.indexOf(\"=\"));", "not-display", 1, ["BC-284"]],
// connect/token-error-body.ts:53: the read cap of a token error body read without a stream cuts `whole`, the body normalised and masked whole for registered values (maskWhole at connect/token-error-body.ts:52, displayText passed at :379; FOUR-SITES-2, as core's twin), so a registered value the cap ends inside is the placeholder by then; screenedTokenErrorText then drops the cut tail and any registered start of DISPLAY_CUT_PREFIX_MIN or more characters (cappedRegisteredMasked, connect/token-error-body.ts:381 and :399) before anything is screened or shown.
["connect/token-error-body.ts", "return { text: whole.slice(0, maxBytes), capped: whole.length > maxBytes };", "masked-before-cut", 1, ["BC-285"]],
// connect/token-error-body.ts:94: withoutTrailingToken, inside withoutCutTail: on the read-cap path it runs only on text already masked whole (connect/token-error-body.ts:399), and on the display path on cutForDisplay's output (connect/token-error-body.ts:386).
["connect/token-error-body.ts", "return text.slice(0, end);", "helper-internal", 1, ["BC-286"]],
// deploy-pasteable.ts:54: withConfirmCommand cuts `masked`, the failure message masked whole for registered values at deploy-pasteable.ts:52 (maskForDisplay), and only when the masked text ends with the CLI's CONFIRM sentence (deploy-pasteable.ts:40 and :53); a value that straddles the sentence is replaced whole, so the masked text is returned uncut (re-cut, d: the message can carry Docker's stderr, packages/agent-server/src/deploy/local-docker.ts:538).
["deploy-pasteable.ts", "return command === undefined ? masked : `${masked.slice(0, -CONFIRM.length)}\\nTo confirm: ${command}`;", "masked-before-cut", 1, ["BC-295"]],
// environment-variable-name.ts:386: maskWholeThenCut (cutForDisplay's cut, display-cut.ts:33): the cut prefix is never shown, only its masked length is used to place the cut in the whole-masked text.
["environment-variable-name.ts", "let end = Math.min(whole.length, masker.mask(text.slice(0, cut)).length);", "helper-internal", 1, ["BC-287"]],
// environment-variable-name.ts:390: maskWholeThenCut cuts `whole`, the text masked whole for registered values at environment-variable-name.ts:382, then masks the cut as a stream end.
["environment-variable-name.ts", "const shown = end < whole.length ? masker.mask(whole.slice(0, end)) : whole;", "helper-internal", 1, ["BC-288"]],
// environment-variable-name.ts:431: withoutRegisteredStartOf drops a trailing registered start of DISPLAY_CUT_PREFIX_MIN or more characters; what is kept is the text before it (used by cutForDisplay and withoutRegisteredStart, display-cut.ts:33 and :43).
["environment-variable-name.ts", "return drop === 0 ? text : text.slice(0, text.length - drop);", "helper-internal", 2, ["BC-289"]],
// environment-variable-name.ts normaliseMaskCut (r5): cuts `whole`, the text normalised (normalisedForDisplay) and masked whole for registered and remembered values (also across kept tabs and newlines), then masks the cut as a stream end; the second drop line above is withoutStartAcrossKeptBreaks, the same rule with kept breaks ignored.
["environment-variable-name.ts", "const shown = masker.mask(whole.slice(0, end));", "helper-internal", 1, ["BC-289"]],
// event-stream.ts:57: PrivateFrameScreen keeps the text before a private key BEGIN header and writes a placeholder for the armor. On the model.delta path its input is built from OutputMaskStream's output (event-stream.ts:140 and :143, flushed at :130-131), which masks each credential-named environment value and saved key from printedErrorSecrets (one read per text stream, event-stream.ts:137-138) and holds back a tail that could start one; screen(), which every emitted text field passes (event-stream.ts:124, :211-221 and :279), withholds whole each string and key holding a saved or known value (withheldWhereKnown, event-stream.ts:89 and :292) before its own frame screen at :69.
["event-stream.ts", "out += text.slice(0, header.index) + \"[redacted private key]\";", "masked-before-cut", 1, ["BC-302"]],
// event-stream.ts:156: the model.delta split at the last safe word gap: `text` is built from OutputMaskStream's output (event-stream.ts:140; :143 joins the held pending text with the frame screen's output), masked for credential-named environment values and saved keys (event-stream.ts:137-138) with a held tail that could start one; the text after the cut is kept as pending, emitted by a later write or the flush, or withheld whole (the overflow placeholder, event-stream.ts:158 and :131, or a retraction, :127), so the cut shows no part of a registered value.
["event-stream.ts", "delta(text.slice(0, safe)); pending = text.slice(safe);", "masked-before-cut", 1, ["BC-303"]],
// framework-command.ts:570: the receipt error message is normalised and masked whole (displayText, r5) before its first two lines are kept, so a multi-line registered value is replaced whole (S4).
["framework-command.ts", "summary: `invalid proof receipt: ${maskForDisplay(error instanceof Error ? displayText(error.message, { keepTab: true, keepNewline: true }).split(/\\r\\n|\\n|\\r/u).slice(0, 2).join(\" \") : String(error))}`, // masked again after the join on every branch: the join can make a value whole (r8 P2-3)", "masked-before-cut", 1, ["BC-290"]],
// model-network-error.ts:265: cutReason cuts `masked`, the reason masked whole for registered values at model-network-error.ts:254 (S5; no marker residual).
["model-network-error.ts", "const kept = masked.slice(0, end).replace(/[\\s,;:]+$/u, \"\");", "masked-before-cut", 1, ["BC-291"]],
// model-network-error.ts:349: capUtf8's shown cut: its only caller passes the vendor reply masked whole for registered values (maskForDisplay at model-network-error.ts:318) before the 2 KiB byte cap (S3).
["model-network-error.ts", "return text.slice(0, end);", "masked-before-cut", 1, ["BC-292"]],
// run-trace-words.ts:71: limits the trace view to whole ask-link records, without shortening any link text.
["run-trace-words.ts", "return links.slice(0, 10000).flatMap((link: unknown) => {", "not-display", 1, ["BC-304"]],
// approvals-command.ts:85: packages/cli/src/approvals-command.ts:85 splits the `--edit key=value` argument at the first `=` that parseEdit located at :83, so it is argv parsing, not a length cut; the halves feed JSON.parse and the edit map, the key half is echoed whole in the duplicate-key usage error at packages/cli/src/approvals-command.ts:90, and a missing `=` is refused with a constant usage message at :84 (4270fe41).
["approvals-command.ts", "const key = raw.slice(0, at), value = raw.slice(at + 1);", "not-display", 1, ["BC-305"]],
// chat-session-erasure.ts:205: packages/cli/src/chat-session-erasure.ts:205 slices the array receipt.heldBy to SHOWN_HOLDERS (3, defined at packages/cli/src/chat-session-erasure.ts:42) whole holder ids; no id text is cut, so this is an array slice of whole items (509bb7b5).
["chat-session-erasure.ts", "parts.push(`held by ${receipt.heldBy.slice(0, SHOWN_HOLDERS).map(show).join(\", \")}${more}`);", "not-display", 1, ["BC-306"]],
// deploy-local-management.ts:622: packages/cli/src/deploy-local-management.ts:622 strips the validated `-<envName>` suffix (environment.length + 1 characters) from the deployment name to rebuild the base name for a printed command; it cuts a known suffix of a validated name, not free text (687deb88).
["deploy-local-management.ts", "const base = environment === undefined ? name : own(parsed, \"name\") ?? name.slice(0, -(environment.length + 1));", "not-display", 1, ["BC-307"]],
// deploy-local-reset-settings.ts:24: packages/cli/src/deploy-local-reset-settings.ts:24 slices the array of formatted `key=value` setting entries (built at packages/cli/src/deploy-local-reset-settings.ts:22) to join all but the last; whole entries are kept and no text is cut here (the per-value cut is displaySetting's, packages/cli/src/deploy-local-reset-settings.ts:14, a display-cut-census-rule.test.ts site) (4c35d650).
["deploy-local-reset-settings.ts", "const list = settings.length === 1 ? settings[0] : `${settings.slice(0, -1).join(\", \")} and ${settings.at(-1)}`;", "not-display", 1, ["BC-308"]],
// deploy-release.ts:321: packages/cli/src/deploy-release.ts:321 strips the validated `-<envName>` suffix (envName.length + 1 characters) from the release name to rebuild the `--name` flag of a follow-up command; it cuts a known suffix, not free text (2772b49b).
["deploy-release.ts", "const base = envName === undefined ? name : name.slice(0, -(envName.length + 1));", "not-display", 1, ["BC-309"]],
// eval-history-command.ts:123: packages/cli/src/eval-history-command.ts:123 splits a `--flag=value` command-line token at its first `=` to get the flag name; it is argv parsing, not a length cut: the flag half is compared against the allowed flags and echoed whole in the option errors at packages/cli/src/eval-history-command.ts:124, :126 and :128, and the value half is not shown (935f1c1c).
["eval-history-command.ts", "const equals = token.indexOf(\"=\"), flag = equals > 0 ? token.slice(0, equals) : token; // --flag=value or --flag value", "not-display", 1, ["BC-310"]],
// memory-erase-command.ts:193: packages/cli/src/memory-erase-command.ts:193 slices the array of record ids to SHOWN (3, packages/cli/src/memory-erase-command.ts:71), so whole ids are listed and the rest counted by moreLine at :196; no id text is cut (fbb43f19).
["memory-erase-command.ts", "const shown = verbose ? ids : ids.slice(0, SHOWN);", "not-display", 1, ["BC-311"]],
// memory-erase-command.ts:373: packages/cli/src/memory-erase-command.ts:373 slices the array of holder record ids to SHOWN_HOLDERS (3, packages/cli/src/memory-erase-command.ts:270) before joining them; whole ids are kept and no id text is cut (046a098c).
["memory-erase-command.ts", "const named = holders.slice(0, SHOWN_HOLDERS).join(\", \");", "not-display", 1, ["BC-312"]],
// runs-command.ts:428: packages/cli/src/runs-command.ts:428 slices the array `dated` of `{ name, modified }` session entries to CHAT_SESSION_ROWS (10, packages/cli/src/runs-command.ts:384); whole entries are kept and no text is cut (505c6059).
["runs-command.ts", "for (const { name } of dated.slice(0, CHAT_SESSION_ROWS)) {", "not-display", 1, ["BC-313"]],
// runs-list-table.ts:41: packages/cli/src/runs-list-table.ts:41 cuts the run id to 8 characters inside shortRunId, whose only caller (packages/cli/src/runs-list-table.ts:58) receives ids already masked whole: packages/cli/src/runs-command.ts:100 uses printable, which calls maskEchoedValue at packages/cli/src/runs-command.ts:91, and packages/cli/src/runs-remote.ts:771 uses human, which calls maskForDisplay at packages/cli/src/runs-remote.ts:481 (62f65f0b).
["runs-list-table.ts", "return (tail.length >= 8 ? tail : id).slice(0, 8);", "masked-before-cut", 1, ["BC-314"]],
// runs-project-auth.ts:87: packages/cli/src/runs-project-auth.ts:87 drops one trailing line break from the credential file text before it is checked and returned for use as an HTTP header value; the text is not displayed, and a bad value is refused with a constant message at packages/cli/src/runs-project-auth.ts:90 (3fff10b7).
["runs-project-auth.ts", "const credential = source.endsWith(\"\\r\\n\") ? source.slice(0, -2) : source.endsWith(\"\\n\") ? source.slice(0, -1) : source;", "not-display", 1, ["BC-315"]],
// census sync: auth/provider-backing.ts non-display/bounded cut.
["auth/provider-backing.ts", "const raw = (explicitProvider ?? (modelId.includes(\"/\") ? modelId.slice(0, modelId.indexOf(\"/\")) : \"\")).toLowerCase();", "not-display", 1, ["BC-316"]],
// census sync: auth-command.ts non-display/bounded cut.
["auth-command.ts", "const flag = eq > 0 ? arg.slice(0, eq) : arg;", "not-display", 2, ["BC-317"]],
// census sync: chat-command/orchestration-chip-line.ts non-display/bounded cut.
["chat-command/orchestration-chip-line.ts", "const indent = \"  \".slice(0, Math.max(0, columns ?? 2));", "not-display", 1, ["BC-318"]],
// census sync: chat-command/tui-routing.ts non-display/bounded cut.
["chat-command/tui-routing.ts", "const flag = token.slice(0, equals);", "not-display", 1, ["BC-319"]],
// census sync: deploy-preflight.ts non-display/bounded cut.
["deploy-preflight.ts", "const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;", "not-display", 1, ["BC-323"]],
// census sync: deploy-preflight.ts non-display/bounded cut.
["deploy-preflight.ts", "const key = value.slice(0, eq);", "not-display", 1, ["BC-324"]],
// census sync: doctor/checks.ts non-display/bounded cut.
["doctor/checks.ts", "measured: `unreadable: ${(file.parseError ?? \"not a JSON object\").slice(0, 80)} — memory recall and writes are blocked`", "not-display", 1, ["BC-325"]],
// census sync: doctor/checks.ts non-display/bounded cut.
["doctor/checks.ts", "measured: `unreadable: ${(file.parseError ?? \"not a JSON object\").slice(0, 80)} — lifecycle hooks are being ignored`", "not-display", 1, ["BC-326"]],
// census sync: doctor/checks.ts non-display/bounded cut.
["doctor/checks.ts", "measured: `unreadable: ${(file.parseError ?? \"not a JSON object\").slice(0, 80)} — installed skill packs cannot load`", "not-display", 1, ["BC-327"]],
// census sync: fleet-command.ts non-display/bounded cut.
["fleet-command.ts", "const line = buf.slice(0, nl.index);", "not-display", 1, ["BC-328"]],
// census sync: fleet-command.ts non-display/bounded cut.
["fleet-command.ts", "const field = colon < 0 ? line : line.slice(0, colon);", "not-display", 1, ["BC-329"]],
// census sync: fleet-command.ts non-display/bounded cut.
["fleet-command.ts", "(res.rawText.trim().length > 0 ? res.rawText.trim().slice(0, 300) : `HTTP ${res.status}`);", "not-display", 1, ["BC-330"]],
// census sync: gateway-auth-store.ts non-display/bounded cut.
["gateway-auth-store.ts", "return trimmed.endsWith(\"/v1\") ? trimmed.slice(0, -3) : trimmed;", "not-display", 1, ["BC-331"]],
// census sync: gateway-cli-commands.ts non-display/bounded cut.
["gateway-cli-commands.ts", "for (const tx of credits.transactions.slice(0, 8)) {", "not-display", 1, ["BC-332"]],
// census sync: gateway-cli-commands.ts non-display/bounded cut.
["gateway-cli-commands.ts", "lines.push(`    ${tx.createdAt.slice(0, 19).replace(\"T\", \" \")}  ${sign}${formatUsd(Math.abs(tx.amountUsd))}  ${detail}  (bal ${formatUsd(tx.balanceAfterUsd)})`);", "not-display", 1, ["BC-333"]],
// census sync: living-memory-hook.ts non-display/bounded cut.
["living-memory-hook.ts", "goal: options.task.slice(0, 400),", "not-display", 1, ["BC-334"]],
// census sync: memory-living-command.ts non-display/bounded cut.
["memory-living-command.ts", "const headerBlock = cursor.slice(0, headerEnd);", "not-display", 1, ["BC-335"]],
// census sync: memory-living-command.ts non-display/bounded cut.
["memory-living-command.ts", "const line = cursor.slice(0, newlineIdx).trim();", "not-display", 1, ["BC-336"]],
// census sync: memory-living-command.ts non-display/bounded cut.
["memory-living-command.ts", "cycleId: `evolve_${proposal.fingerprint.slice(0, 12)}`,", "not-display", 1, ["BC-337"]],
// census sync: memory-multimodal.ts non-display/bounded cut.
["memory-multimodal.ts", "`${idx + 1}. [${h.modality}] ${h.citation} (score=${h.fusedScore.toFixed(4)})\\n   ${h.record.content.replace(/\\s+/g, \" \").slice(0, 180)}`", "not-display", 1, ["BC-338"]],
// census sync: migrate/apply.ts non-display/bounded cut.
["migrate/apply.ts", "const before = existing.slice(0, startIdx).trimEnd();", "not-display", 1, ["BC-339"]],
// census sync: migrate/command.ts non-display/bounded cut.
["migrate/command.ts", "const flag = eq > 0 ? arg.slice(0, eq) : arg;", "not-display", 1, ["BC-340"]],
// census sync: migrate/detect.ts non-display/bounded cut.
["migrate/detect.ts", "summary: `Custom slash command (${text.trim().split(/\\r?\\n/u)[0]?.slice(0, 64) ?? base})`,", "not-display", 1, ["BC-341"]],
// census sync: migrate/detect.ts non-display/bounded cut.
["migrate/detect.ts", "summary = `LangGraph (${graphs.length} graph${graphs.length === 1 ? \"\" : \"s\"}: ${graphs.slice(0, 4).join(\", \") || \"none\"})`;", "not-display", 1, ["BC-342"]],
// census sync: migrate/detect.ts non-display/bounded cut.
["migrate/detect.ts", "metadata = { keys: agentHeaders.slice(0, 12) };", "not-display", 1, ["BC-343"]],
// census sync: migrate/detect.ts non-display/bounded cut.
["migrate/detect.ts", "summary = `Composio toolkit (${apps.length > 0 ? apps.slice(0, 5).join(\", \") : \"config\"}) → Omega 2,235 native tools`;", "not-display", 1, ["BC-344"]],
// census sync: runs-remote.ts non-display/bounded cut.
["runs-remote.ts", "const printed = scan.found.slice(0, 50);", "not-display", 1, ["BC-345"]],
// census sync: sandbox-command.ts non-display/bounded cut.
["sandbox-command.ts", "const line = regExpReplace(buf.slice(0, nl), /\\r$/, \"\");", "not-display", 1, ["BC-346"]],
// census sync: sandbox-command.ts non-display/bounded cut.
["sandbox-command.ts", "processLine(buf.slice(0, nl));", "not-display", 1, ["BC-347"]],
// census sync: sandbox-command.ts non-display/bounded cut.
["sandbox-command.ts", "? `${rows.map((r) => `${r.id}  ${r.name}:${r.tag}  ${r.source}  warm=${r.warmReady}/${r.warmTarget}  ${r.digest.slice(0, 19)}`).join(\"\\n\")}\\n`", "not-display", 1, ["BC-348"]],
// sandbox-command.ts: parseMetadataPair splits a --metadata key=value; the key is validated and sent, never shown cut.
["sandbox-command.ts", "const key = eq > 0 ? raw.slice(0, eq) : \"\", value = eq > 0 ? raw.slice(eq + 1) : \"\";", "not-display", 1, ["BC-350"]],
// census sync: society/member-copies.ts non-display/bounded cut.
["society/member-copies.ts", ": `node-${Buffer.from(nodeId).toString(\"hex\").slice(0, 64)}`;", "not-display", 1, ["BC-349"]],
// agent-mailbox-command.ts:593: splits --peer-edge sender->recipient to read the sender id; the id is validated, never printed cut.
["agent-mailbox-command.ts", "const fromId = value.slice(0, separator).trim();", "not-display", 1, ["BC-353"]],
// auth-command.ts:592: the project backend name is masked whole (maskEchoedSpan) before the 64-character cut.
["auth-command.ts", "const safeBackend = maskEchoedSpan(projectBackend.replace(/[\\p{Cc}\\p{Cf}]/gu, \"\")).slice(0, 64);", "masked-before-cut", 1, ["BC-354"]],
// chat-command.ts:3071: keeps the first three verify findings for the trajectory lessons; slices an array to whole items; no text is cut.
["chat-command.ts", "? verifyTreeReceipt.findings.slice(0, 3).map((f) => `${f.code}: ${f.message}`)", "not-display", 1, ["BC-356"]],
// chat-command.ts:3089: keeps the first two verify findings for the trajectory lessons; slices an array to whole items; no text is cut.
["chat-command.ts", "? verifyTreeReceipt.findings.slice(0, 2).map((f) => f.message)", "not-display", 1, ["BC-357"]],
// cli-main.ts:1892: reads the vendor prefix of a spec model id to pick its key variables; never printed.
["cli-main.ts", "const vendor = model.slice(0, model.indexOf(\":\")).trim().toLowerCase();", "not-display", 1, ["BC-358"]],
// connect/model-registry-import.ts:170: samples the first 50 top-level values of a catalog body to detect its format; slices an array to whole items; no text is cut.
["connect/model-registry-import.ts", ".slice(0, 50)", "not-display", 1, ["BC-359"]],
// connect/model-registry-import.ts:294: names the first six provider ids of the catalog in the refusal; slices an array to whole items; no text is cut.
["connect/model-registry-import.ts", "? `models.dev lists ${ids.length} providers; pick one with --source-provider <id> (for example ${ids.slice(0, 6).join(\", \")})`", "not-display", 1, ["BC-360"]],
// connect/model-registry-import.ts:378: names the first six LiteLLM provider ids in the refusal; slices an array to whole items; no text is cut.
["connect/model-registry-import.ts", "error: `LiteLLM lists ${providers.length} providers; pick one with --source-provider <litellm_provider> (for example ${providers.slice(0, 6).join(\", \")})`,", "not-display", 1, ["BC-361"]],
// connect/model-registry-overlay.ts:1165: compares a model reference's provider prefix with the wanted provider; never printed.
["connect/model-registry-overlay.ts", "if (at > 0 && text.slice(0, at).toLowerCase() === wanted.toLowerCase()) {", "not-display", 1, ["BC-362"]],
// connect/model-registry-overlay.ts:1173: checks a model reference's provider prefix against the provider id shape; never printed.
["connect/model-registry-overlay.ts", "if (colon > 0 && regExpTest(PROVIDER_ID_SHAPE, text.slice(0, colon))) {", "not-display", 1, ["BC-363"]],
// connect/model-registry-overlay.ts:1174: splits a provider:model reference for lookup; never printed.
["connect/model-registry-overlay.ts", "const prefixed = byVendor(text.slice(0, colon), text.slice(colon + 1));", "not-display", 1, ["BC-364"]],
// connect/model-registry-overlay.ts:1179: splits a provider/model reference for lookup; never printed.
["connect/model-registry-overlay.ts", "const qualified = byVendor(text.slice(0, slash), text.slice(slash + 1));", "not-display", 1, ["BC-365"]],
// connect/oauth-flow.ts:316: parses the pasted code#state callback into its code; never printed.
["connect/oauth-flow.ts", "const code = trimmed.slice(0, hashIdx).trim();", "not-display", 1, ["BC-366"]],
// deploy-command.ts:2622: the short sha256 of the bundle this CLI built and hashed (deployed.bundle.sha256), hex only, never free text.
["deploy-command.ts", "`  Bundle          ${deployed.bundle.files} files, sha256 ${deployed.bundle.sha256.slice(0, 12)}`,", "internal-ncr", 1, ["BC-367"]],
// docs-urls.ts:13: splits a docs path from its #anchor to build a docs URL; never cut for display.
["docs-urls.ts", "const rawPath = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;", "not-display", 1, ["BC-368"]],
// doctor/doctor-command.ts:504: the sandbox probe's error is masked whole (maskEchoedSpan) before the 120-character cut.
["doctor/doctor-command.ts", "measured: `could not be checked: ${maskEchoedSpan(error instanceof Error ? error.message : String(error)).slice(0, 120)}`,", "masked-before-cut", 1, ["BC-369"]],
// features/feature-slash.ts:213: splits a typed argument at its separator to read a flag, key or name; the part is matched or validated, never printed cut.
["features/feature-slash.ts", "rawKey = arg1.slice(0, eq);", "not-display", 1, ["BC-370"]],
// features/feature-slash.ts:221: splits a typed argument at its separator to read a flag, key or name; the part is matched or validated, never printed cut.
["features/feature-slash.ts", "rawKey = parsed.positional[0]!.slice(0, eq);", "not-display", 1, ["BC-371"]],
// framework-command.ts:66: drops the .omega/framework tail of a manifest path's parts; slices an array to whole items; no text is cut.
["framework-command.ts", "return parts.slice(0, omegaIdx).join(path.sep) || path.sep;", "not-display", 1, ["BC-372"]],
// hub/hub-command.ts:177: keeps the arguments before --; slices an array to whole items; no text is cut.
["hub/hub-command.ts", "const own = rest.includes(\"--\") ? rest.slice(0, rest.indexOf(\"--\")) : rest;", "not-display", 1, ["BC-373"]],
// memory-command.ts:692: applies --limit to the recalled rows; slices an array to whole items; no text is cut.
["memory-command.ts", "const results = asOfMs !== undefined && limit !== undefined ? filteredResults.slice(0, limit) : filteredResults;", "not-display", 1, ["BC-374"]],
// memory-command.ts:3964: names up to three whole block ids that match an ambiguous prefix; slices an array to whole items; no text is cut.
["memory-command.ts", "const shown = matches.slice(0, 3).map((block) => block.id).join(\", \");", "not-display", 1, ["BC-375"]],
// models-registry-command.ts:341: checks a provider/model id's provider prefix against the known providers; never printed.
["models-registry-command.ts", "if (slash > 0 && knownProviderIds(registry, env).has(id.slice(0, slash).toLowerCase())) {", "not-display", 1, ["BC-376"]],
// models-registry-command.ts:342: splits a provider/model id into provider and model; never cut for display.
["models-registry-command.ts", "return { provider: id.slice(0, slash).toLowerCase(), id: id.slice(slash + 1) };", "not-display", 1, ["BC-377"]],
// models-registry-command.ts:360: checks a provider:model or provider/model id's prefix against the known providers; never printed.
["models-registry-command.ts", "if (at > 0 && at < id.length - 1 && known.has(id.slice(0, at).toLowerCase()))", "not-display", 1, ["BC-378"]],
// models-registry-command.ts:361: splits a provider-qualified model id into provider and model; never cut for display.
["models-registry-command.ts", "return { provider: id.slice(0, at).toLowerCase(), id: id.slice(at + 1) };", "not-display", 1, ["BC-379"]],
// models-registry-command.ts:377: reads a model id's provider prefix to test it against the known providers; never printed.
["models-registry-command.ts", "const prefix = id.slice(0, at).toLowerCase();", "not-display", 1, ["BC-380"]],
// models-registry-command.ts:852: prints the first five skipped entries whole, then a count of the rest; slices an array to whole items; no text is cut.
["models-registry-command.ts", "for (const skip of mapped.skipped.slice(0, 5)) out.line(`  skipped ${skip.id}: ${skip.reason}`);", "not-display", 1, ["BC-381"]],
// models-registry-command.ts:1031: drops the top-level domain label of a base URL host; slices an array to whole items; no text is cut.
["models-registry-command.ts", "const core = labels.length > 1 ? labels.slice(0, -1) : labels;", "not-display", 1, ["BC-382"]],
// models-registry-command.ts:1037: caps a provider id slug made of [a-z0-9._-] from the base URL host at 48 characters; an identifier, not a cut of shown text.
["models-registry-command.ts", ".slice(0, 48) || \"custom\";", "not-display", 1, ["BC-383"]],
// models-registry-command.ts:1086: splits a --header Name=Value at = to read the header name; never printed cut.
["models-registry-command.ts", "const name = value.slice(0, eq).trim();", "not-display", 1, ["BC-384"]],
// project-archive.ts:248: caps the archived sessions at MAX_SESSIONS; slices an array to whole items; no text is cut.
["project-archive.ts", ".slice(0, MAX_SESSIONS)", "not-display", 1, ["BC-385"]],
// run-mcp.ts:392: rewrites a <server>__<tool> name to <server>_<tool> to look it up; no text is dropped.
["run-mcp.ts", "const candidate = `${name.slice(0, separator)}_${name.slice(separator + 2)}`;", "not-display", 1, ["BC-386"]],
// runs-command.ts:518: names up to three whole run ids that match an ambiguous prefix; slices an array to whole items; no text is cut.
["runs-command.ts", "const shown = matches.slice(0, 3).map((run) => run.id).join(\", \");", "not-display", 1, ["BC-387"]],
// sandbox-command.ts:648: keeps the arguments before --; slices an array to whole items; no text is cut.
["sandbox-command.ts", "const head = stopAt === -1 ? args : args.slice(0, stopAt);", "not-display", 1, ["BC-388"]],
// sandbox-command.ts:674: keeps the arguments before -- to look for --help; slices an array to whole items; no text is cut.
["sandbox-command.ts", "const headForHelp = sep === -1 ? args : args.slice(0, sep);", "not-display", 1, ["BC-389"]],
// telemetry/client.ts:97: caps TERM_PROGRAM as a telemetry terminal-kind property; never printed.
["telemetry/client.ts", "if (termProgram) return termProgram.slice(0, 48);", "not-display", 1, ["BC-390"]],
// telemetry/client.ts:99: caps TERM as a telemetry terminal-kind property; never printed.
["telemetry/client.ts", "if (term) return term.slice(0, 48);", "not-display", 1, ["BC-391"]],
// telemetry/crash-scrub.ts:121: keeps the text before an absolute path the scrubber replaces; never printed.
["telemetry/crash-scrub.ts", "const prefix = full.slice(0, full.length - absPath.length);", "not-display", 1, ["BC-392"]],
// telemetry/crash-scrub.ts:165: bounds a crash message before the crash scrubber reads it (scrubCrashText on the next line); telemetry only, never printed.
["telemetry/crash-scrub.ts", ").slice(0, MAX_RAW_CHARS);", "not-display", 1, ["BC-393"]],
// telemetry/crash-scrub.ts:166: caps the scrubbed crash message for the telemetry event; never printed.
["telemetry/crash-scrub.ts", "const errorMessage = scrubCrashText(rawMessage, options).slice(0, MAX_MESSAGE_CHARS);", "not-display", 1, ["BC-394"]],
// telemetry/crash-scrub.ts:168: bounds a crash stack before the crash scrubber reads it (scrubCrashText at the next statement); telemetry only, never printed.
["telemetry/crash-scrub.ts", "const rawStack = (errObj?.stack ?? `${errorName}: ${rawMessage}`).slice(0, MAX_RAW_CHARS);", "not-display", 1, ["BC-395"]],
// telemetry/crash-scrub.ts:172: keeps the first scrubbed stack lines; slices an array to whole items; no text is cut.
["telemetry/crash-scrub.ts", ").slice(0, MAX_STACK_LINES);", "not-display", 1, ["BC-396"]],
// telemetry/crash-scrub.ts:173: caps the scrubbed stack for the telemetry event; never printed.
["telemetry/crash-scrub.ts", "const stackTrace = scrubbedLines.join(\"\\n\").slice(0, MAX_STACK_CHARS);", "not-display", 1, ["BC-397"]],
// telemetry/crash-scrub.ts:177: keeps the top three scrubbed stack frames for the crash fingerprint; slices an array to whole items; no text is cut.
["telemetry/crash-scrub.ts", ".slice(0, 3)", "not-display", 1, ["BC-398"]],
// telemetry/crash-scrub.ts:179: hashes the start of the scrubbed message into the crash fingerprint; never printed.
["telemetry/crash-scrub.ts", "const fpSource = `${errorName}|${topFrames.length > 0 ? topFrames.join(\"|\") : errorMessage.slice(0, 80)}`;", "not-display", 1, ["BC-399"]],
// telemetry/schema.ts:482: caps a telemetry stack_trace or error_message property; never printed.
["telemetry/schema.ts", "return trimmed.slice(0, key === \"stack_trace\" ? MAX_STACK_LEN : 320);", "not-display", 1, ["BC-400"]],
// telemetry/schema.ts:492: caps a telemetry string property after its URL, path and secret-shape checks; never printed.
["telemetry/schema.ts", "return trimmed.slice(0, MAX_STRING_LEN);", "not-display", 1, ["BC-401"]],
// update/package-manager-update.ts:104: rebuilds a Homebrew Cellar path from its parts; slices an array to whole items; no text is cut.
["update/package-manager-update.ts", "const cellar = parts.slice(0, i + 1).join(\"/\");", "not-display", 1, ["BC-402"]],
// chat-command/launch-args.ts:38: splits a launch argument at = to read its flag name; the name is matched, never printed cut.
["chat-command/launch-args.ts", "const flag = equals < 0 ? token : token.slice(0, equals);", "not-display", 1, ["BC-403"]],
// mcp-command.ts:355: names the fields --set changed: the part before =, a whole field name applyMcpEdits accepted; no text is cut.
["mcp-command.ts", "out(`${JSON.stringify({ protocol: \"omega-mcp-edit/v1\", scope, name: updated.name, changed: sets.map((set) => set.slice(0, set.indexOf(\"=\"))), server: redactServerSecrets(updated) })}\\n`);", "not-display", 1, ["BC-404"]],
// mcp-command.ts:357: names the fields --set changed: the part before =, a whole field name applyMcpEdits accepted; no text is cut.
["mcp-command.ts", "out(`Updated MCP server '${updated.name}' (${scope} scope): ${sets.map((set) => set.slice(0, set.indexOf(\"=\"))).join(\", \")}.\\n`);", "not-display", 1, ["BC-405"]],
// mcp-command.ts:1054: splits a --set key=value to read the field name; the name is matched against the supported fields, never printed here.
["mcp-command.ts", "const key = edit.slice(0, equals);", "not-display", 1, ["BC-406"]],
// society/member-output-check.ts:77: bounds the opening of a member's answer the could-not-act patterns read; the words they match are shown through cutForDisplay.
["society/member-output-check.ts", "const opening = text.slice(0, OPENING_CHARS);", "not-display", 1, ["BC-407"]],
// society/member-output-check.ts:121: bounds the goal text the workspace check reads; only a yes or no comes out.
["society/member-output-check.ts", "if (goalSentences(goal.slice(0, 20_000)).some((sentence) => WORKSPACE_ASK.test(sentence)))", "not-display", 1, ["BC-408"]],
// society/member-output-check.ts:125: bounds the goal text the path check reads; only a yes or no comes out.
["society/member-output-check.ts", ".slice(0, 20_000)", "not-display", 1, ["BC-409"]],
// society/member-output-check.ts:127: bounds how many goal words the path check reads; slices an array to whole items; no text is cut.
["society/member-output-check.ts", ".slice(0, 2_000);", "not-display", 1, ["BC-410"]],
// web-command.ts:1141: bounds the recording's MIME type before the speech provider gets it; never shown.
["web-command.ts", "? parsed.mimeType.slice(0, 120)", "not-display", 1, ["BC-411"]],
// web-command.ts:1405: the web page's own notification cuts the finished answer at 160 characters with no ellipsis; the page shows the whole answer. Browser script, so no helper here.
["web-command.ts", "try { new Notification(title, { body: String(body).slice(0, 160), tag: \"omega-turn\" }); } catch (e) {}", "browser-notification", 1, ["BC-412"]],
// gateway/gateway-command.ts:156: reads the bot id, the token's public part before the colon, to scope the stored message claims; never printed.
["gateway/gateway-command.ts", "dedupeStore: createFsGatewayDedupeStore(env, { scope: `telegram:${botToken.slice(0, Math.max(0, botToken.indexOf(\":\")))}` }),", "not-display", 1, ["BC-413"]]
];
/** Census sites bound to the helpers, with the helper calls each file holds (cutForDisplay/cutShaped/maskCutText/maskCapturedCut/maskForDisplay/displayText). */
const HELPER_CALLS: Readonly<Record<string, number>> = {"deploy-agents-output.ts": 1, "bench-repair-artifacts-command.ts": 2, "update/checkout-rollback.ts": 1, "account-command.ts": 2, "bench-readiness-command.ts": 2, "capability-packs-command.ts": 2, "chat-command/run-turn.ts": 1, "chat-plan.ts": 1, "cli-main.ts": 3, "code-worker-case-file-read-model.ts": 1, "code-worker-chat-run-receipt.ts": 1, "code-worker-continuity-next-commands.ts": 1, "code-worker-delegated-session-persistence.ts": 1, "code-worker-interactive-session.ts": 1, "code-worker-mailbox-bridge.ts": 1, "code-worker-patch-capture-persistence.ts": 1, "code-worker-proof-learning-feedback.ts": 1, "code-worker-repl-command.ts": 1, "code-worker-supervisor-answer-response.ts": 1, "code-worker-tool-results.ts": 1, "hub/hub-command.ts": 1, "hub/registry/blocklist.ts": 2, "hub/registry/login.ts": 1, "hub/registry/outdated.ts": 3, "hub/registry/publish.ts": 2, "hub/registry/read.ts": 3, "hub/registry/resolve.ts": 1, "hub/registry/submissions.ts": 2, "plugin-command.ts": 3, "society-run-command.ts": 2, "society/elastic-turn.ts": 3, "society/execution-verifier.ts": 1, "society/fold-tree.ts": 6, "society/society-turn.ts": 3, "web-command.ts": 3, "web-turn-failure.ts": 1,
  // connect/oauth-flow.ts calls none of these helpers now: its token error bodies go through the token-error-body screen,
  // screenedTokenErrorText (called at connect/oauth-flow.ts:314). The screen's own cut of a body longer than its max is
  // its cutForDisplay call (connect/token-error-body.ts:386), bound here, and every return path's whole-text mask, its
  // maskForDisplay calls (connect/token-error-body.ts:381 and :399; S1). Its read-cap cut (:53, BC-285) and the
  // token-run drop (:94, BC-286) are classified: both reach the message only after the whole read text is masked.
  "connect/token-error-body.ts": 3,
  // (S2-S5): the bundle_invalid refusal and the wrong_region text (deploy-region.ts:40 and :43, displayText: normalised, masked whole, then cut; r5), the
  // receipt error (framework-command.ts:570, maskForDisplay) and the --debug Cause line and key-refusal reason
  // (model-network-error.ts:238, :254 and :318, maskForDisplay).
  "deploy-region.ts": 2, "framework-command.ts": 1, "model-network-error.ts": 3,
  // census re-cut (d): the confirm sentence cut masks the failure message whole first (deploy-pasteable.ts:52, maskForDisplay).
  "deploy-pasteable.ts": 1,
  // census re-cut: the runs list table's two column cuts (runs-list-table.ts:72 and :73, cutForDisplay).
  "runs-list-table.ts": 2, "society/member-copies.ts": 1};

describe("the generative bare-cut census", () => {
  const SRC = path.dirname(fileURLToPath(import.meta.url));
  const CANDIDATE = /\.(slice|substring|substr)\(\s*0\s*,/;
  const ELLIPSIS = /…|\.\.\./;
  const SKIP = /(\.test\.|\.spec\.|\/test\/|\/tests\/|\/__tests__\/|\/fixtures?\/|\.d\.ts$|\/dist\/)/;
  const files = (dir: string, rel = ""): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const relative = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) return relative === "chat" || entry.name === "node_modules" ? [] : files(path.join(dir, entry.name), relative);
      return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !SKIP.test(`/${relative}`) ? [relative] : [];
    });

  it("every candidate is classified, with its count; none is new", () => {
    expect(cliMain).toBeTypeOf("object");
    const found = new Map<string, number>();
    for (const file of files(SRC)) {
      for (const line of readFileSync(path.join(SRC, file), "utf8").split("\n")) {
        if (CANDIDATE.test(line) && !ELLIPSIS.test(line)) {
          const key = `${file}\t${line.trim()}`;
          found.set(key, (found.get(key) ?? 0) + 1);
        }
      }
    }
    const expected = new Map(CLASSIFIED.map(([file, code, , count]) => [`${file}\t${code}`, count]));
    const unclassified = [...found].filter(([key, count]) => expected.get(key) !== count).map(([key]) => key);
    const gone = [...expected.keys()].filter((key) => !found.has(key));
    expect(unclassified).toEqual([]);
    expect(gone).toEqual([]);
  });

  it("each census site bound to a helper still calls it", () => {
    for (const [file, calls] of Object.entries(HELPER_CALLS)) {
      const text = readFileSync(path.join(SRC, file), "utf8");
      const found = ["cutForDisplay(", "cutShaped(", "maskCutText(", "maskCapturedCut(", "maskForDisplay(", "displayText("].reduce((sum, name) => sum + text.split(name).length - 1, 0);
      expect(found, file).toBeGreaterThanOrEqual(calls);
    }
  });
});
