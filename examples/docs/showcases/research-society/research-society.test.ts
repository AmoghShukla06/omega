// The research society, keyless: the elastic rounds, what each agent was shown, the claim check,
// the forge and its policy, the review gate, the knowledge graph, the report check, the promotion
// ledger, the trace, and the live-model resolver.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createProviderFromModel, defineHarness, makeForgedToolRecord, type ToolDefinition } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, withRoutedReplay } from "@omega/core/testing";
import { createClaimDesk } from "./claims.ts";
import { RESEARCHER_INSTRUCTIONS } from "./crew.ts";
import { PERCENT_CHANGE_PROBES, forgeReview, measurePercentChange } from "./forge.ts";
import { TRANSIT, buildGraph } from "./graph.ts";
import { liveProvider } from "./live-model.ts";
import { describeRun, traceLines } from "./print.ts";
import { WRITER_INSTRUCTIONS, checkReport } from "./report.ts";
import { REVIEWER_INSTRUCTIONS } from "./review.ts";
import { PERCENT_CHANGE_TOOL, PLAN, societyModel } from "./scripted-model.ts";
import { keyless, main as show } from "./show.ts";
import { QUESTION, main as runLive, type SocietyRun } from "./society.ts";
import { SOURCES, search } from "./sources.ts";

delete process.env.OMEGA_LIVE_MODEL; // a keyless test never picks up a live model

const shownTo = (requests: readonly RecordedRequest[], marker: string) =>
  requests.filter((request) => request.view.system.includes(marker));
const firstInput = (request: RecordedRequest) =>
  request.view.messages.find((message) => message.role === "user")?.text ?? "";
const REJECTED = "40 overnight chargers draw about 6 MW, which leaves 2 MW spare.";

let cached: Promise<{ result: SocietyRun; requests: readonly RecordedRequest[] }> | undefined;
const once = () => (cached ??= keyless());

test("the crew forks one researcher per facet, then re-forks only the challenged one", async () => {
  const { result } = await once();
  assert.deepEqual(result.facets, PLAN);
  assert.deepEqual(result.rounds.map((round) => round.members), [["cost", "winter", "depot"], ["winter"]]);
  assert.deepEqual(result.society, {
    accepted: true,
    lastVerdict: { passed: true, reason: "every facet has verified findings the reviewer accepts" },
    rounds: 2,
    peakMembers: 3
  });
  const [first, second] = result.rounds;
  assert.deepEqual(first!.reopened, ["winter"]);
  assert.deepEqual(second!.reopened, []);
  assert.deepEqual(first!.verdicts.find((v) => v.facet === "winter"), {
    facet: "winter",
    verdict: "challenge",
    reason: "Its only source is VoltBus, a bus maker, writing about its own bus."
  });
});

test("only claims whose check passes are promoted; the rest never reach the reviewer or writer", async () => {
  const { result, requests } = await once();
  const decided = result.rounds.flatMap((round) => round.claims.map((c) => [c.facet, c.decision, c.why]));
  assert.equal(decided.length, 8);
  assert.deepEqual(decided.filter(([, decision]) => decision !== "promote"), [
    ["depot", "reject", "2 is not in the quote"]
  ]);
  assert.equal(result.findings.length, 7);
  assert.ok(!result.findings.some((finding) => finding.claim === REJECTED));
  for (const request of [...shownTo(requests, "You review research findings"),
    ...shownTo(requests, "You write a short research report")]) {
    assert.ok(!firstInput(request).includes("2 MW spare"), "an unverified claim reached a reader");
  }
});

test("the claim check reads the page, not the researcher's words", async (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "research-claims-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pages = join(dir, "pages.json");
  writeFileSync(pages, JSON.stringify(SOURCES));
  const harness = await defineHarness({
    name: "claims",
    rootDir: join(dir, "harness"),
    sandboxOptions: { baseDir: join(dir, "sandboxes") },
    sandbox: "local"
  }).start();
  const desk = createClaimDesk(harness, pages);
  const note = desk.noteClaim("cost") as ToolDefinition;
  const url = SOURCES[0]!.url;
  const noted = await note.execute({ claim: "Diesel costs 1.31 EUR per km.", quote: "cost 1.31 EUR per km", url }, {} as never);
  assert.deepEqual(noted, { recorded: true, tier: "unverified" });
  await note.execute({ claim: "Diesel costs 1.4 EUR per km.", quote: "cost 1.31 EUR per km", url }, {} as never);
  await note.execute({ claim: "Diesel costs 1.31 EUR per km.", quote: "costs 1.31 EUR a km", url }, {} as never);
  const outcomes = await desk.checkNewClaims();
  assert.deepEqual(outcomes.map((o) => [o.decision, o.why]), [
    ["promote", undefined],
    ["reject", `the quote is not word for word in ${url}`],
    ["reject", "1.4 is not in the quote"]
  ]);
  assert.deepEqual(desk.verifiedClaims().map((c) => c.claim), ["Diesel costs 1.31 EUR per km."]);
  assert.equal((await desk.checkNewClaims()).length, 0, "a claim is checked once");
  await harness.stop();
});

test("each agent sees only what it needs; the round-2 researcher starts with the forged tool", async () => {
  const { requests } = await once();
  const researchers = shownTo(requests, "You research one facet");
  const openers = researchers.filter((request) => request.view.toolResults.length === 0);
  assert.equal(openers.length, 4, "four researcher runs: three in round 1, one in round 2");
  for (const opener of openers.slice(0, 3)) {
    assert.deepEqual([...opener.view.tools].sort(),
      ["forge_tool", "note_claim", "read_source", "web_search"]); // no selfHeal, so no improve_tool
  }
  const reopened = openers[3]!;
  assert.ok(reopened.view.tools.includes("percent_change"), "the shared store offers the forged tool");
  assert.match(firstInput(reopened), /not accepted: the reviewer challenged it: Its only source is VoltBus/);
  for (const marker of ["You plan research", "You review research findings", "You write a short research report"]) {
    for (const request of shownTo(requests, marker)) assert.deepEqual(request.view.tools, []);
  }
  assert.ok(researchers.every((request) => request.view.system.includes(RESEARCHER_INSTRUCTIONS)));
  assert.ok(shownTo(requests, "You review research findings").every((r) => r.view.system.includes(REVIEWER_INSTRUCTIONS)));
  assert.ok(shownTo(requests, "You write a short research report").every((r) => r.view.system.includes(WRITER_INSTRUCTIONS)));
});

test("the forge writes one tool, admits it on probes, and never writes a refused one", async () => {
  const { result, requests } = await once();
  const codegen = requests.filter((request) => firstInput(request).startsWith("You are a tool-forging codegen engine"));
  assert.equal(codegen.length, 1, "the refused fetch_grid_load never reached the tool writer");
  assert.match(firstInput(codegen[0]!), /capability: percent_change/);
  const tool = result.decisions.find((decision) => decision.subject.kind === "tool")!;
  assert.equal(tool.decision, "promote");
  assert.equal(tool.subject.id, "percent_change");
  assert.equal(tool.subject.processRef?.agentId, "researcher-cost");
  const probes = tool.groundTruthReceipts[0]!.checks.filter((check) => check.id.startsWith("probe:"));
  assert.deepEqual(probes.map((check) => check.status), ["passed", "passed", "passed"]);
  const out = describeRun(result, ["society"]);
  assert.ok(out.some((line) => line.includes("forge_tool (approved) > percent_change (approved) > note_claim")));
  assert.ok(out.some((line) => line.includes("forge_tool (refused) > note_claim x4")));
});

test("the forge policy and the probe plan", async () => {
  const ask = (capability: string) =>
    forgeReview.approveTool({ id: "a", toolName: "forge_tool", callId: "c", arguments: { capability }, reason: "r" });
  assert.deepEqual(ask("percent_change"), { approved: true, reviewerId: "forge-policy" });
  assert.deepEqual(ask("fetch_grid_load"), {
    approved: false,
    reason: "Only arithmetic tools may be forged here.",
    reviewerId: "forge-policy"
  });
  assert.equal(forgeReview.approvalRequired({ name: "web_search" }), undefined);
  const run = (toolName: string) => forgeReview.approveTool({
    id: "b", toolName, callId: "c", arguments: {}, reason: "r", annotations: { metadata: { forged: true } }
  });
  assert.deepEqual(run("percent_change"), { approved: true, reviewerId: "forge-policy" });
  assert.deepEqual(run("fetch_grid_load"), { approved: false, reason: "Only arithmetic tools may run here.", reviewerId: "forge-policy" });

  const gap = { capability: "percent_change", reason: "r", turn: 1 };
  const record = (code: string) => makeForgedToolRecord({
    name: "percent_change",
    description: "d",
    code,
    inputSchemaProperties: PERCENT_CHANGE_TOOL.inputSchema
  });
  const reached = async (code: string) => {
    const plan = measurePercentChange(record(code), gap)!;
    const runs = await Promise.all(plan.probes.map((p) => plan.executeWith(p.script, {} as never)));
    return runs.map((run) => run.exitCode === 0);
  };
  assert.deepEqual(await reached(PERCENT_CHANGE_TOOL.code), [true, true, true]);
  const wrong = PERCENT_CHANGE_TOOL.code.replace("/ input.from", "/ input.to"); // divides by the wrong number
  assert.deepEqual(await reached(wrong), [false, false, false]);
  assert.equal(measurePercentChange(record(PERCENT_CHANGE_TOOL.code), { ...gap, capability: "fetch_grid_load" }), undefined);
  assert.equal(PERCENT_CHANGE_PROBES.length, 3);
});

test("the graph keeps typed relations from verified quotes, and reaches a finding by one hop", async () => {
  const { result } = await once();
  assert.equal(TRANSIT.id, "norhaven-transit");
  assert.deepEqual(result.graph.edges, [
    "Harbour depot -requires-> Eastside substation",
    "Norhaven Grid -owns-> Eastside substation",
    "Norhaven Transit -owns-> Harbour depot"
  ]);
  const hop = result.reach.find((hit) => hit.hops === 1)!;
  assert.equal(hop.url, "https://grid.norhaven.test/eastside-2025");
  assert.ok(!hop.text.includes("Harbour"), "the grid statement never names the depot");
  const empty = await buildGraph([]);
  assert.deepEqual(empty.edges, []);
});

test("the report is refused until every sentence rests on the findings it cites", async () => {
  const { result, requests } = await once();
  assert.equal(result.report.accepted, true);
  assert.deepEqual(result.report.drafts.map((draft) => draft.problems), [
    ['"Moving all 120 buses would save about 4 million EUR a year." cites no finding.'],
    []
  ]);
  const writer = shownTo(requests, "You write a short research report");
  assert.equal(writer.length, 2);
  assert.match(firstInput(writer[0]!), /Relations in the findings:\n- Harbour depot -requires-> Eastside substation/);
  assert.match(firstInput(writer[1]!), /Your last draft was refused:\n- "Moving all 120 buses/);
  assert.deepEqual(checkReport(result.report.text, result.findings), []);
  assert.equal(result.report.sources.length, result.findings.length);
  assert.equal(result.report.sources[5], '[6] Nordic Transport Research Institute, "Battery buses in winter: 2024 trial results", https://nordic-bus-trial.test/winter-2024');

  const findings = result.findings;
  assert.deepEqual(checkReport("Buses are cheap [9].", findings), ['"Buses are cheap ." cites a finding that does not exist.']);
  assert.deepEqual(checkReport("A battery bus costs 0.8 EUR per km [1].", findings), [
    '"A battery bus costs 0.8 EUR per km ." says 0.8, which none of its findings says.'
  ]);
});

test("one hash-chained ledger holds the tool admission and every claim decision", async () => {
  const { result } = await once();
  assert.equal(result.chainValid, true);
  assert.deepEqual(result.decisions.map((d) => `${d.subject.kind} ${d.decision}`), [
    "tool promote",
    ...Array.from({ length: 2 }, () => "memory promote"),
    "memory reject",
    ...Array.from({ length: 5 }, () => "memory promote")
  ]);
});

test("the trace shows the approval, the adoption and the new tool offered from the next turn", async () => {
  const { result } = await once();
  const lines = traceLines(result);
  const at = (text: string) => lines.findIndex((line) => line.includes(text));
  assert.ok(at("tool.approval.resolved   approved by forge-policy") < at("tool_forge.adopted       percent_change"));
  assert.equal(lines[at("tool_forge.adopted") + 1], "model.requested          turn 4, 5 tools offered");
  assert.equal(lines.at(-1), "run.finished             6 tool results");
});

test("every part prints", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const part of ["society", "report", "ledger", "trace"]) {
    const { lines } = await show(part);
    assert.ok(lines.length > 5, part);
  }
  await assert.rejects(show("nothing"), /No part nothing/);
});

test("the live entry point runs the whole society on the provider it is given, and prints every part", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.openai, societyModel, () =>
    runLive(createProviderFromModel(MODELS.openai)));
  assert.equal(result.society.accepted, true);
  const printed = log.mock.calls.map((call) => String(call.arguments[0]));
  for (const head of ["question: ", "graph:", "promotion ledger: 9 decisions, hash chain valid", "run.started"]) {
    assert.ok(printed.some((line) => line.startsWith(head)), head);
  }
});

test("the fake search ranks by shared words and never touches the network", () => {
  assert.equal(search("battery bus range in winter")[0]!.url, "https://voltbus.test/e12");
  assert.deepEqual(search("zzz"), []);
  assert.match(QUESTION, /Harbour depot/);
});

test("the live model comes from OMEGA_LIVE_MODEL and names the missing key", () => {
  assert.throws(() => liveProvider({}), /Set OMEGA_LIVE_MODEL=<vendor:model>/);
  assert.throws(() => liveProvider({ OMEGA_LIVE_MODEL: "openai:gpt-4o-mini" }), /needs OPENAI_API_KEY/);
  const provider = liveProvider({ OMEGA_LIVE_MODEL: "openai:gpt-4o-mini", OPENAI_API_KEY: "test" });
  assert.equal(provider.id, "openai:gpt-4o-mini");
  const azureEndpoint = { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com" };
  assert.throws(() => liveProvider({ OMEGA_LIVE_MODEL: "azure:my-gpt-4o", ...azureEndpoint }), /azure:my-gpt-4o needs AZURE_OPENAI_API_KEY\./);
  assert.equal(liveProvider({ OMEGA_LIVE_MODEL: "azure:my-gpt-4o", ...azureEndpoint, AZURE_OPENAI_API_KEY: "test-key" }).id, "azure:my-gpt-4o");
});
