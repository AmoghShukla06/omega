# 21 · Parallel read-only research agent
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/21-parallel-readonly-research/index.test.mjs applies-to=sdk -->

Demonstrates: [Runtime tool controls](../../../docs/public-docs/components/tools-runtime-controls.md#runtime-tool-controls) · [Run read-only tools in parallel](../../../docs/public-docs/how-to/tools/run-read-only-tools-in-parallel.md) · [Limit turns and tool calls](../../../docs/public-docs/how-to/agents/limit-turns-and-tool-calls.md)

A research agent searches a small paper library, reads the top abstracts and saves a note. Four runtime tool controls keep it fast and bounded, and none of them changes a tool's body:

- `toolConcurrency` runs the read-only calls of one turn in parallel.
- `maxToolCalls` caps the tool calls of the whole run.
- `projectResultForModel` shows the model a short summary of a big result, while your code keeps all of it.
- `repeatPolicy: "reuse-until-mutation"` answers an identical repeat search without running it, as long as nothing has been written since.

## When to use

- **Slow read-only tools should run at the same time.** See [2. A slow read that fans out, and a write that runs alone](#2-a-slow-read-that-fans-out-and-a-write-that-runs-alone).
- **A tool returns more than the model needs to read.** See [1. A big search the model sees as a summary, and never runs twice for nothing](#1-a-big-search-the-model-sees-as-a-summary-and-never-runs-twice-for-nothing).
- **The model repeats the same call.** See [1. A big search the model sees as a summary, and never runs twice for nothing](#1-a-big-search-the-model-sees-as-a-summary-and-never-runs-twice-for-nothing).

## When not to use

- **Whole branches of work should run in parallel, not one turn's tool calls.** Use [37 · Parallel research fan-out](../37-parallel-research-fanout/README.md).
- **Your tools write, or depend on each other's results.** Keep the default of one call at a time: [Tools](../../../docs/public-docs/components/tools.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/21-parallel-readonly-research/index.test.mjs -->
```bash
node examples/cookbook/21-parallel-readonly-research/index.mjs
```

<!-- output-of: node examples/cookbook/21-parallel-readonly-research/index.mjs -->
```text
answer: I read 3 abstracts on retrieval (2020-2024) and saved a one-line note.
tool search_papers search_1 ok=true
tool fetch_abstract fetch_1 ok=true
tool fetch_abstract fetch_2 ok=true
tool fetch_abstract fetch_3 ok=true
tool search_papers search_2 ok=true (repeat of search_1, not run)
tool save_note note_1 ok=true
fetch_abstract calls in flight at once: 3
search_papers returned 4 hits; the model was shown {"total":4,"top":[{"id":"p1","title":"Retrieval-augmented generation for knowledge-intensive tasks"},{"id":"p2","title":"Dense passage retrieval for open-domain question answering"},{"id":"p5","title":"Corrective retrieval-augmented generation"}]}
notes: ["retrieval: Retrieval-augmented generation for knowledge-intensive tasks (2020); Dense passage retrieval for open-domain question answering (2020); Corrective retrieval-augmented generation (2024)"]
```

The three `fetch_abstract` calls overlap, the second search is answered without running, and the model reads 3 of the 4 hits while `toolResults` keeps all 4.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/21-parallel-readonly-research/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/21-parallel-readonly-research/index.mjs
```

The live run gives the model up to four tool turns (`maxTurns: 4`) and stops at six model calls so it can search, fetch abstracts in parallel, and save a note (a one-turn run stops after searching and never reaches `save_note`). Because a live model plans its own calls, repeat suppression is only guaranteed in the keyless run; if a live model never calls `save_note`, the recipe prints a warning and exits non-zero.
<!-- /tabs -->

## How it works

<details><summary>Imports</summary>

<!-- include: examples/cookbook/21-parallel-readonly-research/index.mjs#L17-L19 -->
```js
import { InMemoryTraceSink, createOmega, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, toolOutputs } from "@omega/core/testing";
```

</details>

### 1. A big search the model sees as a summary, and never runs twice for nothing

<!-- include: examples/cookbook/21-parallel-readonly-research/index.mjs#L39-L55 -->
```js
  // A read-only, idempotent search whose result is big. The model is shown only the projection; the
  // caller's toolResults keep every hit. repeatPolicy suppresses an identical search with no write since.
  const searchPapers = tool({
    name: "search_papers",
    description: "Search the paper library by keyword. Returns the number of hits and the top three ids and titles.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true, idempotent: true, repeatPolicy: "reuse-until-mutation" },
    projectResultForModel: (output) => ({
      total: output.hits.length,
      top: output.hits.slice(0, 3).map(({ id, title }) => ({ id, title }))
    }),
    execute: ({ query }) => {
      timeline.push(`start search_papers ${query}`, `end search_papers ${query}`);
      const word = query.toLowerCase();
      return { query, hits: LIBRARY.filter((paper) => paper.title.toLowerCase().includes(word)) };
    }
  });
```

`projectResultForModel` changes only the tool message sent to the model. `result.toolResults` keeps the full output: four hits, each with an abstract of over 400 characters. The model gets `{ total, top }`, less than a fifth of the size, and the tool message in `result.messages` holds the same projection.

`repeatPolicy: "reuse-until-mutation"` takes effect when the tool is also annotated `readOnly: true` (unless it declares `idempotent: false`). With those, a call with the same name and arguments as an earlier successful call does not run, as long as no write has run since. Instead the runtime:

- returns `ok: true` with `metadata: { repeatSuppressed: true, repeatPolicy, priorCallId }`;
- records a `tool.repeat_suppressed` trace event;
- shows the model a receipt (`repeated: true`, `priorCallId` and guidance to use the earlier result) instead of the data.

<details><summary>Source</summary>

The projection is applied to the tool message only, and a suppressed repeat sends its receipt unprojected: `packages/core/src/runtime.ts:8565-8569`. The field's contract: `packages/core/src/types.ts:2102-2106`. The repeat guard, its three conditions, its metadata, its trace event and the receipt: `packages/core/src/runtime.ts:7273-7320`, documented at `packages/core/src/types.ts:2023-2032`.

</details>

### 2. A slow read that fans out, and a write that runs alone

<!-- include: examples/cookbook/21-parallel-readonly-research/index.mjs#L57-L84 -->
```js
  // A slow read-only lookup. Several of these in one turn run in parallel.
  const fetchAbstract = tool({
    name: "fetch_abstract",
    description: "Fetch one paper's abstract by id.",
    inputSchema: { id: { type: "string", enum: LIBRARY.map((paper) => paper.id) } },
    annotations: { readOnly: true },
    execute: async ({ id }) => {
      timeline.push(`start fetch_abstract ${id}`);
      await delay(latencyMs);
      timeline.push(`end fetch_abstract ${id}`);
      const { title, year, abstract } = LIBRARY.find((paper) => paper.id === id);
      return { id, title, year, abstract };
    }
  });

  // A write (no readOnly annotation). It runs alone, in order, and resets the repeat guard.
  const saveNote = tool({
    name: "save_note",
    description: "Save a short research note.",
    inputSchema: { text: "string" },
    execute: async ({ text }) => {
      timeline.push("start save_note");
      await delay(5);
      notes.push(text);
      timeline.push("end save_note");
      return { saved: true, notes: notes.length };
    }
  });
```

The runtime decides per call whether it may run in parallel. A call is serial unless its tool is annotated `readOnly: true`, and even then it is serial when it needs approval, has a `repeatPolicy`, or carries the serial execution-order marker. So `fetch_abstract` fans out, while `save_note` (no annotations) and `search_papers` (it has a `repeatPolicy`) run alone.

A serial call is a barrier: everything before it finishes first, and nothing after it starts until it ends. Only a run of consecutive parallel-safe calls fans out, up to `toolConcurrency` at a time. Results always come back in the order the model asked for them.

Running any tool that is not `readOnly` also clears the repeat guard. A search after `save_note` runs again, because the write may have changed what it would return.

<details><summary>Source</summary>

Which calls are serial: `packages/core/src/runtime.ts:8660-8709`. The dispatcher's barriers, bounded fan-out and input-order results: `packages/core/src/tool-dispatch.ts:34-59`. A tool that is not `readOnly` clears the guard when it runs: `packages/core/src/runtime.ts:8260-8263`.

</details>

### 3. What the scripted model asks for

<!-- include: examples/cookbook/21-parallel-readonly-research/index.mjs#L100-L125 -->
```js
// 2. The scripted model: search, then read the top three abstracts in one turn (and, by mistake, repeat
//    the search), then save a note, then answer. A live model plans its own calls.
export const QUESTION = "What do recent papers say about retrieval? Read the top abstracts and save a one-line note.";

export const SCRIPTED_TURNS = [
  { content: "", toolCalls: [{ id: "search_1", name: "search_papers", arguments: { query: "retrieval" } }] },
  (request) => {
    const [search] = lastToolOutputs(request);
    return {
      content: "",
      toolCalls: [
        ...search.output.top.map((hit, index) => ({ id: `fetch_${index + 1}`, name: "fetch_abstract", arguments: { id: hit.id } })),
        { id: "search_2", name: "search_papers", arguments: { query: "retrieval" } }
      ]
    };
  },
  (request) => {
    const read = lastToolOutputs(request).filter((result) => result.name === "fetch_abstract");
    const text = `retrieval: ${read.map((result) => `${result.output.title} (${result.output.year})`).join("; ")}`;
    return { content: "", toolCalls: [{ id: "note_1", name: "save_note", arguments: { text } }] };
  },
  (request) => {
    const years = toolOutputs(request).filter((result) => result.name === "fetch_abstract").map((result) => result.output.year);
    return `I read ${years.length} abstracts on retrieval (${Math.min(...years)}-${Math.max(...years)}) and saved a one-line note.`;
  }
];
```

Turn 2 reads the ids from the projection the model was shown, so the fetches follow the top three hits (`p1`, `p2`, `p5`). The three fetches start before any of them ends, and then the guard answers the repeated search. Turn 3 writes the note from the abstracts, and turn 4 answers from the fetched years.

### 4. The app and the run

<!-- include: examples/cookbook/21-parallel-readonly-research/index.mjs#L131-L161 -->
```js
// 3. The app. `toolConcurrency` lets up to four read-only calls of one turn run at once. `trace` is an
//    in-memory sink so the run's events can be inspected.
export function createResearchApp({ model, tools, toolConcurrency = 4, maxTurns, trace = new InMemoryTraceSink() }) {
  return createOmega({
    providers: [model],
    tools,
    toolConcurrency,
    trace,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    agents: [
      {
        id: "researcher",
        name: "Researcher",
        instructions:
          "You research a paper library. Search first, then fetch every abstract you need in the same turn, " +
          "then save one short note with save_note, then answer in one or two sentences.",
        model: model.id,
        tools: tools.map((definition) => definition.name)
      }
    ]
  });
}

// 4. The run. maxToolCalls is a per-run option of the runtime; app.run() forwards it to the agent's run.
export async function runResearch({ model = createModel(), question = QUESTION, toolConcurrency = 4, maxToolCalls = 8, maxTurns, latencyMs } = {}) {
  const research = createResearchTools(latencyMs !== undefined ? { latencyMs } : {});
  const trace = new InMemoryTraceSink();
  const app = createResearchApp({ model, tools: research.tools, toolConcurrency, maxTurns, trace });
  const output = await app.run("researcher", question, { maxToolCalls });
  return { output, timeline: research.timeline, notes: research.notes, trace, app };
}
```

`toolConcurrency` on `createOmega` is the runtime default for every agent. It defaults to 4, or to 1 when the app sets `approvalRequired`; 1 runs every call in order, and an agent spec's own `toolConcurrency` overrides it. Values are rounded down and raised to at least 1.

`maxToolCalls` belongs to one runtime run, and it must be a positive integer. It counts the calls the model planned, across all turns, whether or not they would have succeeded. A call past the cap:

- gets `ok: false` and the error "Tool call skipped: this run reached its maximum of N planned tool calls.";
- carries `metadata.runtimeToolCallBudgetDenied: true`;
- never runs its body.

Once the cap is reached, the next model request has `toolChoice: "none"`, so the model has to answer.

`app.run()` forwards `maxToolCalls` to the runtime run of the agent it runs. With routed handoffs each hop is its own run and gets the full cap; pass one `toolCallBudget` to cap the whole chain.

<details><summary>Source</summary>

The runtime option and its default of 4 (1 with `approvalRequired`): `packages/core/src/runtime.ts:1951-1962`, `packages/core/src/runtime.ts:2466`. The agent override: `packages/core/src/types.ts:1155-1162`, applied at `packages/core/src/runtime.ts:9098-9101`. `maxToolCalls`: documented at `packages/core/src/runtime.ts:1480-1485`, checked at `packages/core/src/runtime.ts:2821-2823`, counted per plan at `packages/core/src/runtime.ts:6743-6751`, skipped calls at `packages/core/src/runtime.ts:6893-6941`, the answer turn at `packages/core/src/runtime.ts:6806-6825` and `packages/core/src/runtime.ts:5287-5291`. `app.run()` forwards the run options: `packages/core/src/framework.ts:1889-1893`, `packages/core/src/framework.ts:5227-5233`, and ends in `runtime.run()`: `packages/core/src/canonical-agent-controller.ts:173`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `maxToolCalls` caps one agent run. Through `app.run(input, { maxToolCalls })` each hop of a routed handoff gets the full cap; pass one `toolCallBudget` to cap the whole chain.
> - `repeatPolicy` suppresses nothing on a tool that is not `readOnly: true` or declares `idempotent: false` (registering such a tool emits the warning `OMEGA_TOOL_REPEAT_POLICY_INACTIVE`), and it matches only identical arguments after a successful call.
> - A call refused later by validation or approval still counts toward `maxToolCalls`. The count starts from zero on every run.

<details><summary>Source</summary>

Options that `app.run()` recognises: `packages/core/src/framework.ts:7727-7735`; an unknown agent id throws: `packages/core/src/framework.ts:1826-1840`. The count is kept per run and reserved when the plan arrives: `packages/core/src/runtime.ts:4533`, `packages/core/src/runtime.ts:6743-6751`.

</details>

## Try this

- Change the `toolConcurrency` default of `runResearch` to 1. The fetches run one after another, and the run prints `fetch_abstract calls in flight at once: 1`.
- Set `idempotent: false` on `search_papers`. The second search runs again, and its line loses `(repeat of search_1, not run)`.
- Change the `maxToolCalls` default of `runResearch` to 4. The second search is skipped with `ok=false`, and the next turn runs no tools, so the scripted `save_note` call is refused too and the run prints `notes: []`.

## Next

<!-- cards -->
- [Run read-only tools in parallel](../../../docs/public-docs/how-to/tools/run-read-only-tools-in-parallel.md): the task-sized version of this recipe.
- [Tools: runtime tool controls](../../../docs/public-docs/components/tools-runtime-controls.md#runtime-tool-controls): projections, the repeat policy and parallel calls, with every option.
- [Runtime options: maxToolCalls](../../../docs/public-docs/components/runtime-and-context-options.md#maxtoolcalls-and-toolcallbudget): the per-run cap, and a budget shared across runs.
- [37 · Parallel research fan-out](../37-parallel-research-fanout/README.md): fan out whole workflow branches, not the tool calls of one turn.
<!-- /cards -->