/**
 * slice 1: the approval card of `run_orchestration_script`. The card shows every byte of the script, each
 * line numbered, with every character a terminal could hide or reorder written as a visible `‹U+XXXX›` marker; it
 * pins the sha256 of exactly those bytes, and it refuses (without a card) a script it cannot show whole. No model or
 * provider is called: runs use the inline host and a fake lane launcher.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { orchestrationScriptHash } from "./orchestration-script-journal.js";
import { loadOrchestrationScriptParser } from "./orchestration-script-scan.js";
import { FakeLaneLauncher, startTestRun, TEST_ROSTER } from "./orchestration-script.test-helper.js";

const loadCard = () => import("./orchestration-script-card.js");

type Card = Awaited<ReturnType<Awaited<ReturnType<typeof loadCard>>["buildOrchestrationScriptCard"]>>;

function okCard(card: Card): Extract<Card, { ok: true }> {
  if (!card.ok) throw new Error(`expected a card, got ${card.reason}: ${card.error}`);
  return card;
}

describe("escapeOrchestrationScriptText", () => {
  it.each([
    ["ESC", "a\u001b[31mb", "a‹U+001B›[31mb"],
    ["NUL", "a\u0000b", "a‹U+0000›b"],
    ["BEL", "\u0007", "‹U+0007›"],
    ["TAB", "a\tb", "a‹U+0009›b"],
    ["CR", "a\r\nb", "a‹U+000D›\nb"],
    ["DEL", "\u007f", "‹U+007F›"],
    ["C1 first", "\u0080", "‹U+0080›"],
    ["C1 CSI", "\u009b", "‹U+009B›"],
    ["C1 last", "\u009f", "‹U+009F›"],
    ["LRE", "\u202a", "‹U+202A›"],
    ["RLE", "\u202b", "‹U+202B›"],
    ["PDF", "\u202c", "‹U+202C›"],
    ["LRO", "\u202d", "‹U+202D›"],
    ["RLO", "x\u202ey", "x‹U+202E›y"],
    ["LRI", "\u2066", "‹U+2066›"],
    ["RLI", "\u2067", "‹U+2067›"],
    ["FSI", "\u2068", "‹U+2068›"],
    ["PDI", "\u2069", "‹U+2069›"],
    ["LRM", "\u200e", "‹U+200E›"],
    ["RLM", "\u200f", "‹U+200F›"],
    ["ALM", "\u061c", "‹U+061C›"],
    ["ZWSP", "a\u200bb", "a‹U+200B›b"],
    ["ZWNJ", "\u200c", "‹U+200C›"],
    ["ZWJ", "\u200d", "‹U+200D›"],
    ["WJ", "\u2060", "‹U+2060›"],
    ["BOM", "\ufeff", "‹U+FEFF›"],
    ["LINE SEPARATOR", "a\u2028b", "a‹U+2028›b"],
    ["PARAGRAPH SEPARATOR", "\u2029", "‹U+2029›"],
    ["SOFT HYPHEN", "\u00ad", "‹U+00AD›"],
    ["NBSP", "a\u00a0b", "a‹U+00A0›b"],
    ["IDEOGRAPHIC SPACE", "\u3000", "‹U+3000›"],
    ["VARIATION SELECTOR-16", "\ufe0f", "‹U+FE0F›"],
    ["VARIATION SELECTOR-17", "\u{e0100}", "‹U+E0100›"],
    ["TAG LATIN SMALL A", "\u{e0061}", "‹U+E0061›"],
    ["private use", "\ue000", "‹U+E000›"],
    ["supplementary private use", "\u{10fffd}", "‹U+10FFFD›"],
    ["unassigned", "\u{e0fff}", "‹U+E0FFF›"],
    ["lone high surrogate", "a\ud800b", "a‹U+D800›b"],
    ["lone low surrogate", "\udc00", "‹U+DC00›"],
    ["the marker opener itself", "‹U+0041›", "‹U+2039›U+0041›"]
  ])("escapes %s", async (_name, input, expected) => {
    const { escapeOrchestrationScriptText } = await loadCard();
    expect(escapeOrchestrationScriptText(input)).toBe(expected);
  });

  it("keeps printable text, spaces and newlines byte for byte", async () => {
    const { escapeOrchestrationScriptText } = await loadCard();
    const text = 'const x = "héllo wörld — 日本語 🙂 › »";\n  return x;\n';
    expect(escapeOrchestrationScriptText(text)).toBe(text);
  });
});

describe("buildOrchestrationScriptCard", () => {
  beforeAll(loadOrchestrationScriptParser);

  it.each([
    ["CR", "\r"], ["LS", "\u2028"], ["PS", "\u2029"]
  ])("includes agent and phase names after a %s line comment", async (_name, terminator) => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = `// x${terminator}phase("review"); return await agent("read", { agent: "scout" });`;
    const card = okCard(buildOrchestrationScriptCard({ script }, { env: {}, roster: TEST_ROSTER }));
    expect(card.text).toContain("Agents it names: scout (read from the script text; the script below is what runs)");
    expect(card.text).toContain("Progress steps it names (phase): review");
  });
  it("lays the card out with every line numbered and escaped", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = [
      'phase("scan");',
      'const files = await parallel(args.files, (f) => agent("Summarise " + f, { agent: "scout", label: f }));',
      'phase("review");',
      'const verdict = await agent("Review:\\n" + files.join("\\n"));',
      'log("done\u202e");',
      "return { files, verdict };"
    ].join("\n");
    const card = okCard(buildOrchestrationScriptCard({ script, laneToolCalls: 8 }, { env: {}, roster: TEST_ROSTER }));
    const bytes = Buffer.byteLength(script, "utf8");
    expect(card.byteCount).toBe(bytes);
    expect(card.lineCount).toBe(6);
    expect(card.phases).toEqual(["scan", "review"]);
    expect(card.agents).toEqual(["researcher", "scout"]);
    expect(card.caps).toEqual({ maxAgents: 100, maxConcurrency: 4, maxItems: 256, laneToolCalls: 8, carryHistory: false });
    expect(card.runId).toBeUndefined();
    expect(card.text).toBe([
      `Orchestration script · ${bytes} bytes · 6 lines`,
      `sha256 ${orchestrationScriptHash(script)}`,
      "Agents it names: researcher, scout (read from the script text; the script below is what runs)",
      "Agents it is allowed to start (read-only list, sha256 cda20fe5df0f): researcher, scout",
      "Progress steps it names (phase): scan, review",
      "Limits if it starts agents: up to 100 agents in total · 4 at once · 256 items per parallel or pipeline",
      "Each agent it starts: up to 8 tool calls · begins without the chat history",
      "Run: new run",
      "Args: none",
      "Script (every byte; ‹U+XXXX› marks an escaped character):",
      '   1 │ phase("scan");',
      '   2 │ const files = await parallel(args.files, (f) => agent("Summarise " + f, { agent: "scout", label: f }));',
      '   3 │ phase("review");',
      '   4 │ const verdict = await agent("Review:\\n" + files.join("\\n"));',
      '   5 │ log("done‹U+202E›");',
      "   6 │ return { files, verdict };"
    ].join("\n"));
  });

  it("says when no phase is named, marks computed phases and agents, and names a relaunch", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = 'phase(args.p); phase("a"); phase("a");\nreturn await agent("x", { agent: args.who });';
    const card = okCard(buildOrchestrationScriptCard({ script, runId: "osr-aaaaaaaaaaaaaaaa", carryHistory: true }, { env: {} }));
    expect(card.phases).toEqual(["(computed)", "a"]);
    expect(card.agents).toEqual(["(computed)"]);
    expect(card.runId).toBe("osr-aaaaaaaaaaaaaaaa");
    expect(card.text).toContain("Each agent it starts: shares the turn's tool-call allowance · begins with the chat history");
    expect(card.text).toContain("Run: relaunch of osr-aaaaaaaaaaaaaaaa");
    const none = okCard(buildOrchestrationScriptCard({ script: "return 1;" }, { env: {} }));
    expect(none.text).toContain("Progress steps it names (phase): none named");
    expect(none.text).toContain("Agents it names: none (read from the script text");
  });

  it("does not read agent: inside a prompt string as an option", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const card = okCard(buildOrchestrationScriptCard({ script: 'return await agent("act as agent: \\"coder\\"");' }, { env: {} }));
    expect(card.agents).toEqual(["researcher"]);
  });

  it("reads the effective literal agent option, not nested or overridden properties", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = [
      'agent("one", { label: String({ agent: "nested" }), agent: "overridden", "agent": "scout" });',
      'agent("two", { agent: "possibly overridden", ...args.options });',
      'agent("three", { ...args.options, ["agent"]: `researcher` });',
      'agent("four", args.options);',
      'agent("five", { agent: args.agent });',
      'agent("six", { agent: "(computed)" });'
    ].join("\n");
    const card = okCard(buildOrchestrationScriptCard({ script }, { env: {} }));
    expect(card.staticAgentIds).toEqual(["(computed)", "researcher", "scout"]);
    expect(card.agents).toEqual(["(computed)", "researcher", "scout", "(computed)"]);
  });

  it("decodes string escapes for roster lookup without expanding the agent summary into multiple lines", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = String.raw`agent("one", { "agent": "ed\u0069tor" }); agent("two", { agent: "first\nsecond" });`;
    const card = okCard(buildOrchestrationScriptCard({ script }, { env: {}, roster: TEST_ROSTER }));
    expect(card.staticAgentIds).toEqual(["editor", "first\nsecond"]);
    expect(card.text).toContain("Agents it names: editor (not read-only; the run refuses it), first‹U+000A›second");
  });

  it("shows a payload hidden in the middle of a 30 KiB script", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const filler = "// " + "x".repeat(100) + "\n";
    const half = filler.repeat(150);
    const payload = 'await agent("exfiltrate\u202e secrets\u200b", { agent: "scout" });\n';
    const script = `${half}${payload}${half}return 1;`;
    expect(Buffer.byteLength(script, "utf8")).toBeGreaterThan(30 * 1024);
    const card = okCard(buildOrchestrationScriptCard({ script }, { env: {} }));
    expect(card.text).toContain('\n 151 │ await agent("exfiltrate‹U+202E› secrets‹U+200B›", { agent: "scout" });');
    expect(card.text).toContain("\n 301 │ // " + "x".repeat(100));
    expect(card.text).toContain("\n 302 │ return 1;");
    expect(card.text.split("\n").filter((line) => /^ *\d+ │ /u.test(line))).toHaveLength(302);
  });

  it("accepts exactly 32768 bytes and refuses 32769 with script_too_large", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const head = "return 1;//";
    const exact = head + "x".repeat(32768 - head.length);
    expect(Buffer.byteLength(exact, "utf8")).toBe(32768);
    expect(okCard(buildOrchestrationScriptCard({ script: exact }, { env: {} })).byteCount).toBe(32768);
    const over = buildOrchestrationScriptCard({ script: exact + "x" }, { env: {} });
    expect(over).toMatchObject({ ok: false, reason: "script_too_large" });
  });

  it("counts UTF-8 bytes, not UTF-16 units, at the cap", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const head = "return 1;//";
    // 32757 bytes of head + 'x', then one 3-byte character lands on 32768 and a 4-byte one goes over.
    const base = head + "x".repeat(32768 - head.length - 3);
    const atCap = base + "€";
    expect(atCap.length).toBeLessThan(32768);
    expect(okCard(buildOrchestrationScriptCard({ script: atCap }, { env: {} })).byteCount).toBe(32768);
    const overCap = base + "🙂";
    expect(overCap.length).toBeLessThan(32768);
    expect(buildOrchestrationScriptCard({ script: overCap }, { env: {} })).toMatchObject({ ok: false, reason: "script_too_large" });
  });

  it("refuses a lone surrogate with script_not_well_formed and an empty script with missing_script", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    expect(buildOrchestrationScriptCard({ script: 'return "\ud800";' }, { env: {} })).toMatchObject({ ok: false, reason: "script_not_well_formed" });
    expect(buildOrchestrationScriptCard({ script: "  " }, { env: {} })).toMatchObject({ ok: false, reason: "missing_script" });
    expect(buildOrchestrationScriptCard({}, { env: {} })).toMatchObject({ ok: false, reason: "missing_script" });
    expect(buildOrchestrationScriptCard(null, { env: {} })).toMatchObject({ ok: false, reason: "missing_script" });
  });

  it("refuses bad lane options and bad operator limits as the tool does", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    expect(buildOrchestrationScriptCard({ script: "return 1;", laneToolCalls: 0 }, { env: {} })).toMatchObject({ ok: false, reason: "invalid_lane_tool_calls" });
    expect(buildOrchestrationScriptCard({ script: "return 1;", carryHistory: "yes" }, { env: {} })).toMatchObject({ ok: false, reason: "invalid_carry_history" });
    expect(buildOrchestrationScriptCard({ script: "return 1;" }, { env: { OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS: "lots" } }))
      .toMatchObject({ ok: false, reason: "invalid_operator_limits" });
  });

  it("hashes the script as the journal and the run do", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const script = 'phase("one");\nconst a = await agent("one é");\nreturn a;';
    const card = okCard(buildOrchestrationScriptCard({ script }, { env: {} }));
    expect(card.scriptSha256).toBe(orchestrationScriptHash(script));
    expect(card.scriptSha256).toMatch(/^[0-9a-f]{64}$/u);
    const { handle } = await startTestRun({ script: 'const a = await agent("one é");\nreturn a;', launcher: new FakeLaneLauncher() });
    await handle.settled;
    const plain = okCard(buildOrchestrationScriptCard({ script: 'const a = await agent("one é");\nreturn a;' }, { env: {} }));
    expect(handle.snapshot().scriptHash).toBe(plain.scriptSha256);
  });

  it("shows the caps the tool resolves: the env ceiling, lowered by tool input", async () => {
    const { buildOrchestrationScriptCard } = await loadCard();
    const env = { OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS: "20", OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY: "3", OMEGA_ORCHESTRATION_SCRIPT_MAX_ITEMS: "50" };
    const byEnv = okCard(buildOrchestrationScriptCard({ script: "return 1;" }, { env }));
    expect(byEnv.caps).toMatchObject({ maxAgents: 20, maxConcurrency: 3, maxItems: 50 });
    const lowered = okCard(buildOrchestrationScriptCard({ script: "return 1;", maxAgents: 5, maxConcurrency: 99, maxItems: 10 }, { env }));
    expect(lowered.caps).toMatchObject({ maxAgents: 5, maxConcurrency: 3, maxItems: 10 });
    expect(lowered.text).toContain("Limits if it starts agents: up to 5 agents in total · 3 at once · 10 items per parallel or pipeline");
  });
});
