// Home's pieces as markup (STUDIO-10X §6.2): a card shows only what is declared and true; the lists say what waits and
// what ran with no id in sight; Needs attention starts collapsed; an empty project names no framework as supported.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioEntry, StudioInterrupt } from "@omega/studio-protocol/client";
import { AgentCard } from "./AgentCard.js";
import { EmptyProject, MANIFEST_SNIPPET, NOT_YET } from "./EmptyProject.js";
import {
  StartSampleCard, StartSampleNotice, SAMPLES_EMPTY, SAMPLES_FAILED, SAMPLES_LOADING, SAMPLES_RETRY, type StartSampleCardProps
} from "./StartSampleCard.js";
import { AttentionSection, RecentSection, WaitingSection } from "./HomeSections.js";

const NOW = Date.parse("2026-10-16T12:00:00.000Z");
const entry = (id: string, label: string, kind = "workflow"): StudioEntry => ({
  id, kind, label, source: { module: `./${id}.ts`, export: "workflow" }, status: "ready", loadError: null, runnable: true, default: false, fingerprint: null
} as StudioEntry);
const card = (props: Partial<Parameters<typeof AgentCard>[0]> = {}) => renderToStaticMarkup(
  <AgentCard entry={entry("support", "Support")} shape={{ kind: "text", field: "question" }} purpose={undefined} examples={[]} last={undefined} now={NOW}
    onAsk={() => undefined} onOpen={() => undefined} sending={false} {...props} />
);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const ID = /\b(thread|workflow_run|run)_[0-9a-f-]{6,}/;

describe("an agent card", () => {
  it("has its name, kind, an ask box, Never run and Open, and nothing it was not given", () => {
    const html = card();
    expect(text(html)).toBe("Support Workflow Ask Support Never run Open");
    expect(html).toContain('placeholder="Ask Support…"');
    expect(html).not.toContain("agent-purpose");
    expect(html).not.toContain("example-chip");
    expect(html).not.toContain("disabled");
  });

  it("shows the declared purpose, up to three example chips, and the last run with its status word", () => {
    const html = card({ purpose: "Answers order questions.", examples: ["My order A-1001 never arrived", "Cancel my subscription"],
      last: { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } });
    expect(text(html)).toContain("Answers order questions.");
    expect(html.match(/data-testid="example-chip"/g)).toHaveLength(2);
    expect(text(html)).toContain("Last run 3 min ago · Done");
  });

  it("for a form agent names the required fields and offers Open; for an undeclared input says where it is given, never 'any JSON value'", () => {
    expect(text(card({ shape: { kind: "structured", fields: ["order_id", "amount", "country"] } }))).toContain("Input: order_id, amount, country Open");
    expect(text(card({ shape: { kind: "free" } }))).toContain("Takes a JSON input, typed on its page Open");
    // Open starts a new conversation, not filled from the last run; with a JSON example the entry declares, it opens on that.
    const ran = text(card({ shape: { kind: "free" }, last: { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } }));
    expect(ran).toContain("Takes a JSON input, typed on its page Open");
    for (const shape of [{ kind: "free" } as const, { kind: "structured", fields: [] } as const]) {
      expect(text(card({ shape, last: { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } }))).not.toContain("any JSON value");
      expect(text(card({ shape }))).not.toContain("any JSON value");
    }
    const declared = { ...entry("support", "Support"), examples: ["{\"topic\": \"refunds\"}"] } as unknown as StudioEntry;
    expect(text(card({ shape: { kind: "free" }, entry: declared }))).toContain("Opens with an example input to edit Open");
  });
});

describe("Home while omega dev is stopped (live false: words, no action, never a greyed one)", () => {
  it("an agent card keeps its name, kind, purpose and last run, with no button, field, chip, link or Run", () => {
    for (const shape of [{ kind: "text", field: "question" } as const, { kind: "structured", fields: ["order_id"] } as const]) {
      const html = card({ live: false, shape, purpose: "Answers order questions.", examples: ["My order A-1001 never arrived"],
        last: { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } });
      expect(html).not.toMatch(/<(button|input|select|textarea|a)\b/);
      expect(html).not.toContain("disabled");
      expect(text(html)).toBe("Support Workflow Answers order questions. Last run 3 min ago · Done");
    }
  });

  it("Waiting and Recent rows keep their words and open nothing", () => {
    const interrupt = { id: "i1", runId: "workflow_run_1a2b3c4d5e", threadId: "thread_9f8e7d6c5b", entryId: "review-gate", kind: "approval", tool: null,
      createdAt: new Date(NOW - 120_000).toISOString() } as unknown as StudioInterrupt;
    const waiting = renderToStaticMarkup(<WaitingSection items={[interrupt]} agentOf={() => "Review gate"} titleOfThread={() => undefined} now={NOW} live={false} />);
    expect(waiting).not.toMatch(/<a\b/);
    expect(text(waiting)).toBe("Waiting for you Review gate needs your approval 2 min ago");
    const recent = renderToStaticMarkup(<RecentSection now={NOW} titles={new Map([["thread_1", "Refund for A-1001"]])} live={false} rows={[{
      threadId: "thread_1", entryId: "support", agent: "Support", thread: { id: "thread_1", name: "Refund for A-1001", runs: [] },
      look: { word: "Done", icon: "check", tone: "success" }, at: new Date(NOW - 600_000).toISOString(), turns: 2
    }]} />);
    expect(recent).not.toMatch(/<a\b/);
    expect(text(recent)).toBe("Recent chats Done Support Refund for A-1001 10 min ago 2 turns");
  });
});

describe("Home's lists", () => {
  const interrupt = { id: "i1", runId: "workflow_run_1a2b3c4d5e", threadId: "thread_9f8e7d6c5b", entryId: "review-gate", kind: "approval", tool: null,
    createdAt: new Date(NOW - 120_000).toISOString() } as unknown as StudioInterrupt;

  it("Waiting for you: what waits, on which conversation, how long, and Review; no ids", () => {
    const html = renderToStaticMarkup(<WaitingSection items={[interrupt]} agentOf={() => "Review gate"} titleOfThread={() => "Refund for A-1001"} now={NOW} />);
    expect(text(html)).toBe("Waiting for you Review gate needs your approval “ Refund for A-1001 ” 2 min ago Review");
    // The quotes sit outside the words a narrow row cuts, so a cut title still closes its quote.
    expect(html).toContain('“<span class="wait-row-words">Refund for A-1001</span>”');
    expect(html).toContain('href="#/t/thread_9f8e7d6c5b?run=workflow_run_1a2b3c4d5e&amp;tab=decision"');
    expect(text(html)).not.toMatch(ID);
    expect(renderToStaticMarkup(<WaitingSection items={[]} agentOf={() => ""} titleOfThread={() => undefined} now={NOW} />)).toBe("");
  });

  it("Recent: status, agent, what was asked, when and turns; the full title on hover", () => {
    const long = "My order A-1001 never arrived and the tracking page says it was delivered to someone else";
    const row = (threadId: string) => ({
      threadId, entryId: "support", agent: "Support", thread: { id: threadId, name: threadId, runs: [] },
      look: { word: "Done", icon: "check", tone: "success" } as const, at: new Date(NOW - 600_000).toISOString(), turns: 2
    });
    const html = renderToStaticMarkup(<RecentSection now={NOW} titles={new Map([["thread_1a2b3c4d5e", long], ["thread_9f8e7d6c5b", null]])}
      rows={[row("thread_1a2b3c4d5e"), row("thread_9f8e7d6c5b"), row("thread_0a0b0c0d0e")]} />);
    const [first, second, third] = html.split("<li>").slice(1).map(text);
    expect(first).toMatch(/^Done Support My order A-1001 never arrived and the tracking page says…? 10 min ago 2 turns$/);
    expect(html).toContain(`title="${long}"`);
    // Read, and no words to title it by: said quietly. Still being read: nothing yet. Never the id the server named it by.
    expect(second).toBe("Done Support No text input 10 min ago 2 turns");
    expect(third).toBe("Done Support 10 min ago 2 turns");
    expect(text(html)).not.toMatch(ID);
  });

  it("Recent offers one link to the newest chat, the first row, and only when rows open", () => {
    const row = (threadId: string) => ({ threadId, entryId: "support", agent: "Support", thread: { id: threadId, name: threadId, runs: [] },
      look: { word: "Done", icon: "check", tone: "success" } as const, at: new Date(NOW - 600_000).toISOString(), turns: 2 });
    const rows = [row("thread_newest"), row("thread_older")];
    const live = renderToStaticMarkup(<RecentSection now={NOW} titles={new Map()} rows={rows} />);
    expect(live).toContain('<a data-testid="recent-newest" href="#/t/thread_newest">Open newest chat</a>');
    expect(renderToStaticMarkup(<RecentSection now={NOW} titles={new Map()} rows={rows} live={false} />)).not.toContain("Open newest chat");
  });

  it("Needs attention starts collapsed, with the server's words and fix", () => {
    const html = renderToStaticMarkup(<AttentionSection items={[{ entryId: "legacy", label: "Legacy", problem: "package @acme/crm is missing", fix: "Run pnpm add @acme/crm" }]} />);
    expect(html).toContain("<details class=\"attention\">");
    expect(text(html)).toBe("Needs attention (1) Legacy package @acme/crm is missing Run pnpm add @acme/crm");
    expect(renderToStaticMarkup(<AttentionSection items={[]} />)).toBe("");
  });
});

describe("an empty project", () => {
  it("says so, shows a manifest that parses, and names only the LangGraph configs that open as supported", () => {
    const html = renderToStaticMarkup(<EmptyProject project="support-desk" />);
    expect(text(html)).toContain("No agents found in support-desk.");
    expect(JSON.parse(MANIFEST_SNIPPET).entries[0]).toEqual({ id: "support", kind: "workflow", module: "./src/support.ts", export: "workflow" });
    expect(text(html)).toContain("Studio opens Omega projects, and a LangGraph project whose root langgraph.json names Python ./file.py:graph graphs or JavaScript or TypeScript graphs. OpenAI Agents and CrewAI bridges are not bundled with automatic Studio discovery yet.");
    expect(text(html)).not.toContain("LangGraph, OpenAI Agents and CrewAI projects don't open here yet.");
    expect(html).not.toMatch(/Start from a sample/);
    expect(html).not.toContain('data-testid="found-framework"');
  });

  it("card and NOT_YET list agree on 'not bundled' scoping for CrewAI and OpenAI Agents, TypeScript LangGraph, and --debug-port", () => {
    const html = renderToStaticMarkup(<EmptyProject project="crew-sample" />);
    const shown = text(html);
    expect(shown).toContain("OpenAI Agents and CrewAI bridges are not bundled with automatic Studio discovery yet.");
    const crewEntry = NOT_YET.find(([what]) => what === "OpenAI Agents SDK and CrewAI projects");
    expect(crewEntry).toBeDefined();
    expect(crewEntry![1]).toContain("not bundled");
    expect(shown).not.toContain("or TypeScript sources");
    expect(shown).toContain("--debug-port (debugpy)");
  });

  it("names a langgraph.json it found, in one line, and says which LangGraph configs still do not open", () => {
    const html = renderToStaticMarkup(<EmptyProject project="graphs" found={["langgraph.json"]} />);
    expect(html).toContain(`<p data-testid="found-framework">Found <code>langgraph.json</code>. LangGraph configs that use dotted module selectors, `
      + `object-form Python graph locations, a Python env file path, Python dependencies, python_version or other settings Studio does not apply `
      + `don&#x27;t open here yet.</p>`);
    expect(html).not.toContain("TypeScript sources don&#x27;t open here yet.");
    expect(html).not.toContain("LangGraph projects don&#x27;t open here yet.");
    expect(html.match(/data-testid="found-framework"/g)).toHaveLength(1);
    // The line is words only: no control that would imply Studio opens it (critique B2).
    expect(/<p data-testid="found-framework">([\s\S]*?)<\/p>/.exec(html)?.[1]).not.toMatch(/<button|<a /);
  });
});

describe("start from a sample", () => {
  const list = {
    canCreate: true, reason: null,
    samples: [{
      id: "support-desk", name: "Support desk", purpose: "Three agents on fictional Acme data.", folder: "studio-samples/support-desk",
      agents: [{ label: "Support", kind: "Workflow" }, { label: "Research team", kind: "Team" }, { label: "Order router", kind: "Workflow" }]
    }]
  };
  const render = (props: Partial<StartSampleCardProps> = {}) => renderToStaticMarkup(
    <StartSampleCard list={list} project="scratch" phase="idle" live onAsk={() => undefined} onCreate={() => undefined} onCancel={() => undefined} {...props} />
  );

  it("names the sample and its agents, and asks nothing until Use this sample (a quiet button, not the page's primary)", () => {
    const html = render();
    expect(text(html)).toBe("Start from a sample Support desk . Three agents on fictional Acme data. Support · Workflow Research team · Team Order router · Workflow Use this sample");
    expect(html).toMatch(/data-variant="secondary"[^>]*data-testid="start-sample-use"/);
    expect(html).not.toContain('data-variant="primary"');
  });

  it("asks before it writes: the folder and omega.studio.json, said whole, with Create the one filled button and Cancel", () => {
    const html = render({ phase: "asking" });
    expect(text(html)).toContain("Create ./studio-samples/support-desk here? Studio copies the sample into it and writes omega.studio.json , listing its 3 agents. Nothing else in scratch changes.");
    expect(html.match(/data-variant="primary"/g)).toHaveLength(1);
    expect(html).toMatch(/data-variant="primary"[^>]*data-testid="start-sample-create"/);
    expect(html).toContain('data-testid="start-sample-cancel"');
    expect(html).not.toContain('data-testid="start-sample-use"');
  });

  it("once created says what was written and that the agents come once loaded; a refusal is said in the server's words", () => {
    const created = { sample: "support-desk", folder: "studio-samples/support-desk", manifest: "omega.studio.json", entries: ["support"] };
    expect(text(render({ phase: "created", created }))).toContain("Created ./studio-samples/support-desk and omega.studio.json . Its agents show here as soon as omega dev has loaded them.");
    expect(render({ phase: "created", created })).not.toContain("<button");
    expect(text(render({ phase: "asking", problem: "./studio-samples/support-desk is already there." }))).toContain("Not created: ./studio-samples/support-desk is already there.");
  });

  it("where one cannot be created is one plain line with no button; with omega dev unreachable, no button at all", () => {
    const html = render({ list: { ...list, canCreate: false, reason: "This project already has agents; a sample goes in a folder with none." } });
    expect(text(html)).toContain("This project already has agents; a sample goes in a folder with none.");
    expect(html).not.toContain("<button");
    expect(render({ live: false })).not.toContain("<button");
    expect(render({ live: false, phase: "asking" })).not.toContain("<button");
  });

  it("keeps an empty catalog's card and the server's explanation, without offering creation", () => {
    const reason = "This Studio was installed without its samples.";
    const empty = { samples: [], canCreate: false, reason };
    const html = render({ list: empty });
    expect(html).toContain('data-testid="start-sample"');
    expect(html).toContain('data-state="empty"');
    expect(html).toContain('class="quiet"');
    expect(text(html)).toBe(`Start from a sample ${reason}`);
    expect(html).toContain('data-testid="start-sample-reason"');
    expect(html).not.toMatch(/<(button|input|a)\b/);
    const home = renderToStaticMarkup(<EmptyProject project="scratch" start={
      <StartSampleCard list={empty} project="scratch" phase="idle" live onAsk={() => undefined} onCreate={() => undefined} onCancel={() => undefined} />
    } />);
    expect(home.indexOf('data-testid="start-sample"')).toBeGreaterThan(-1);
    expect(home.indexOf('data-testid="start-sample"')).toBeLessThan(home.indexOf('id="start-add"'));
    expect(text(home)).toContain(reason);
  });

  it("explains an empty catalog without a reason, even if it claims creation is allowed", () => {
    for (const canCreate of [false, true]) {
      for (const phase of ["idle", "asking", "creating"] as const) {
        const html = render({ list: { samples: [], canCreate, reason: null }, phase });
        expect(text(html)).toBe(`Start from a sample ${SAMPLES_EMPTY}`);
        expect(html).not.toContain("<button");
      }
    }
  });

  it("shows a quiet, busy catalog read instead of hiding the card or offering creation", () => {
    const html = renderToStaticMarkup(<StartSampleNotice state="loading" live onRetry={() => undefined} />);
    // Not the ready card's test id: a wait for the card (e2e/start-sample.spec.ts) must not end on this notice.
    expect(html).toContain('data-testid="start-sample-notice"');
    expect(html).not.toContain('data-testid="start-sample"');
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('class="muted"');
    expect(html).toContain('role="status"');
    expect(text(html)).toBe(`Start from a sample ${SAMPLES_LOADING}`);
    expect(html).not.toContain("<button");
  });

  it("distinguishes a failed catalog read and offers retry only while the page can act", () => {
    const html = renderToStaticMarkup(<StartSampleNotice state="failed" live onRetry={() => undefined} />);
    expect(html).toContain('data-testid="start-sample-notice"');
    expect(html).not.toContain('data-testid="start-sample"');
    expect(html).toContain('data-state="failed"');
    expect(html).toContain('class="problem"');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('aria-busy="true"');
    expect(text(html)).toBe(`Start from a sample ${SAMPLES_FAILED}. ${SAMPLES_RETRY}`);
    expect(html).toContain('data-testid="start-sample-retry"');
    expect(html).not.toContain('data-testid="start-sample-create"');
    const away = renderToStaticMarkup(<StartSampleNotice state="failed" live={false} onRetry={() => undefined} />);
    expect(text(away)).toBe(`Start from a sample ${SAMPLES_FAILED}.`);
    expect(away).not.toContain("<button");
    // The read's own reason follows, as Home's agents-list failure does; an empty one falls back to the sentence.
    const said = renderToStaticMarkup(<StartSampleNotice state="failed" message="omega dev answered 500" live onRetry={() => undefined} />);
    expect(text(said)).toBe(`Start from a sample ${SAMPLES_FAILED}: omega dev answered 500 ${SAMPLES_RETRY}`);
    const blank = renderToStaticMarkup(<StartSampleNotice state="failed" message="  " live={false} />);
    expect(text(blank)).toBe(`Start from a sample ${SAMPLES_FAILED}.`);
  });

  it("an empty catalog with an empty reason still explains itself", () => {
    const html = renderToStaticMarkup(<StartSampleNotice state="empty" reason="" />);
    expect(text(html)).toBe(`Start from a sample ${SAMPLES_EMPTY}`);
  });

  it("says the words site claims gate CT approved (activation-001, approvals 165ec4f5)", () => {
    expect([SAMPLES_LOADING, SAMPLES_FAILED, SAMPLES_EMPTY, SAMPLES_RETRY])
      .toEqual(["Reading samples…", "Studio could not read the samples", "No samples are available.", "Read samples again"]);
  });

  it("comes first on the empty project when given; Using another framework? lists what Studio can't do yet, one click away", () => {
    const html = renderToStaticMarkup(<EmptyProject project="scratch" start={<p data-testid="start-slot">sample</p>} />);
    expect(html.indexOf('data-testid="start-slot"')).toBeLessThan(html.indexOf('id="start-add"'));
    expect(html).toMatch(/<details class="not-yet" data-testid="not-yet"><summary>What Studio can&#x27;t do yet<\/summary>/);
    expect(html.match(/<li>/g)).toHaveLength(NOT_YET.length);
    expect(text(html)).toContain("Opening a LangGraph config with dotted module selectors, object-form Python graph locations, a Python env file path, Python dependencies,"
      + " python_version or other settings Studio does not apply · until each is proven on an unmodified project");
    expect(text(html)).not.toContain("TypeScript sources ·");
    expect(text(html)).toContain("Python LangGraph supports --debug-port (debugpy); Node uses --inspect");
    expect(text(html)).not.toContain("Node's --inspect only");
    expect(text(html)).not.toContain("Opening a LangGraph project ·");
  });

  it("shows one Waiting row for a conversation with several questions, with the count and a link to the first", () => {
    const ask = (id: string, thread: string, ms: number) => ({ id, runId: `workflow_run_${id}`, threadId: thread, entryId: "approval-pair", kind: "approval", tool: null,
      createdAt: new Date(NOW - ms).toISOString() }) as unknown as StudioInterrupt;
    const html = renderToStaticMarkup(<WaitingSection items={[ask("a", "thread_1", 120_000), ask("b", "thread_1", 60_000), ask("c", "thread_2", 30_000)]}
      agentOf={() => "Approval pair"} titleOfThread={() => undefined} now={NOW} live />);
    const rows = [...html.matchAll(/data-testid="home-waiting-row"[^>]*>([\s\S]*?)<\/a>/g)].map((match) => text(match[1]!));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Approval pair has 2 questions waiting for you");
    expect(rows[0]).toContain("2 min ago");
    expect(rows[1]).toContain("Approval pair needs your approval");
    expect(html.match(/data-interrupt-id="a"/g)).toHaveLength(1);
  });

  it("groups the questions of one run that has no conversation by the run", () => {
    const ask = (id: string) => ({ id, runId: "workflow_run_x", threadId: null, entryId: "approval-pair", kind: "approval", tool: null, createdAt: new Date(NOW - 1000).toISOString() }) as unknown as StudioInterrupt;
    const html = renderToStaticMarkup(<WaitingSection items={[ask("a"), ask("b")]} agentOf={() => "Approval pair"} titleOfThread={() => undefined} now={NOW} live />);
    expect(html.match(/data-testid="home-waiting-row"/g)).toHaveLength(1);
    expect(html).toContain("has 2 questions waiting for you");
  });
});
