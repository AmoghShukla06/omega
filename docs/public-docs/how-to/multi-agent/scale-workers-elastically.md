# Scale workers elastically
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma2/elastic-workers.ts applies-to=sdk -->

Run one worker per unit of work, as many as the work has but only a few at a time, and rerun only the units that failed, when you learn how much parallel work there is at run time.

## When to use

- **The number of parts is known only at run time,** such as packages in a release ([steps](#steps)).
- **Only a few should run at once** ([Run the rounds, with limits](#run-the-rounds-with-limits)).
- **Failed parts should be rerun alone** while the check fails ([Split the work into units](#split-the-work-into-units)).

<details><summary>Source</summary>

The live test runs the page's `units`, `join` and `check` with a real model writing each section: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma2/elastic-workers.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI all four sections (`## api`, `## billing`, `## search`, `## web`) were written and the check passed. The OpenAI command below runs in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **A fixed handful of parts** ([Fan out research](fan-out-research.md)).
- **Each part needs its own plan and review** ([Units that need their own planning](#variations)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Trees and elastic crews](../../orchestration/society.md#trees-and-elastic-crews) on the Societies page.
- To run on OpenAI, an `OPENAI_API_KEY`. The check below replays recorded responses and needs no key.

The example writes release notes: one section per changed package, each by its own worker.

## Steps

<!-- steps -->
### Split the work into units

A unit is an id and the text its worker gets. Derive the units from what is still missing, so a later round asks only for the gaps.

<!-- include: examples/docs/how-to/multi-agent/hma2/elastic-workers.ts#L4-L18 -->
```ts
import { runAgent, runElasticSociety, type MemberResult, type ParallelUnit } from "@omega/core";

export const CHANGES: Record<string, string[]> = {
  api: ["Orders return 409 on a duplicate idempotency key."],
  billing: ["Invoices show the tax rate per line."],
  search: ["Product search tolerates typos."],
  web: ["Checkout keeps the cart after a session timeout."]
};

// Step 1: one unit of work per package that has no section yet.
export function units(sections: ReadonlyMap<string, string>): ParallelUnit[] {
  return Object.keys(CHANGES)
    .filter((pkg) => !sections.has(pkg))
    .map((pkg) => ({ id: pkg, subtask: `Package ${pkg}:\n- ${CHANGES[pkg]!.join("\n- ")}` }));
}
```

### Write the worker

A worker solves one unit and returns text. Here it is one agent turn; it could be a tool call or a [subagent](supervise-cli-coding-agents.md).

<!-- include: examples/docs/how-to/multi-agent/hma2/elastic-workers.ts#L21-L31 -->
```ts
const writer = {
  name: "Release-notes writer",
  instructions: "Write the release-notes section for the package: a '## <package>' line, " +
    "then the changes as bullets.",
  model: "openai:gpt-4o-mini"
};

export async function writeSection(unit: ParallelUnit): Promise<string> {
  const run = await runAgent(writer, unit.subtask, { maxTurns: 1 }); // (1)
  return String(run.content);
}
```

<!-- annotations -->
1. A worker that throws, such as on a vendor error, is recorded as a failed member. The round goes on.

### Join the results and check them

`join` keeps what came back. `check` passes only when every package has a section; its `reason` says which are missing.

<!-- include: examples/docs/how-to/multi-agent/hma2/elastic-workers.ts#L34-L46 -->
```ts
export function join(sections: Map<string, string>, results: readonly MemberResult[]) {
  for (const member of results) {
    const text = member.output.trim();
    if (member.error === undefined && text !== "") sections.set(member.unit.id, text); // (1)
  }
}

export function check(sections: ReadonlyMap<string, string>) {
  const missing = Object.keys(CHANGES).filter((pkg) => !sections.has(pkg));
  return missing.length === 0
    ? { passed: true, reason: "every package has a section" }
    : { passed: false, reason: `missing sections: ${missing.join(", ")}` };
}
```

<!-- annotations -->
1. A member with an error or empty output leaves a gap for the next round.

### Run the rounds, with limits

<!-- include: examples/docs/how-to/multi-agent/hma2/elastic-workers.ts#L49-L69 -->
```ts
export async function main() {
  const sections = new Map<string, string>();
  const result = await runElasticSociety({
    decomposeParallel: async () => units(sections),
    solveMember: writeSection,
    collaborate: async (results) => join(sections, results),
    verify: async () => check(sections),
    maxMembers: 8, // (1)
    maxConcurrent: 2,
    circuitBreakerRounds: 3, // (2)
    deadlineMs: Date.now() + 5 * 60_000, // (3)
    onProgress: (stage, meta) => {
      if (stage === "society_forked") {
        console.log(`round ${meta.round}: ${meta.solved} written, ${meta.failed} failed`);
      }
    }
  });
  console.log(`accepted=${result.accepted} rounds=${result.rounds} peak=${result.peakMembers}`);
  console.log([...sections.keys()].sort().map((pkg) => sections.get(pkg)).join("\n"));
  return { result, sections };
}
```

<!-- annotations -->
1. `maxMembers` limits simultaneous members (default 8); `maxConcurrent` further caps them at 2 here (default `maxMembers`). Every returned unit runs in waves in that round. Enforce separate total-unit, model-call or spend limits if needed.
2. Stop after 3 rounds in a row in which every worker failed, as during an outage. 3 is the default.
3. An absolute time in epoch milliseconds, not a duration. Without it, only the circuit breaker, an abort `signal` and a cap of 1000 rounds stop a run that does not pass.
<!-- /steps -->

Each round calls `decomposeParallel`, runs the units, calls `collaborate`, then `verify`. A failed verdict's `reason` and `observed` reach the next `decomposeParallel` as its `feedback` argument; this example reads the map of sections instead.

<details><summary>Source</summary>

The loop, its defaults and its stop conditions (`packages/core/src/elastic-society.ts:241-495`); the concurrency limit (`packages/core/src/elastic-society.ts:186-203`); a failed member (`packages/core/src/elastic-society.ts:309-425`).

</details>

## Check that it works

Run the example against recorded OpenAI responses. The vendor refuses the `web` worker with `429` in round 1, so round 2 forks one worker, for `web` only:

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/elastic-workers.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/elastic-workers-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/elastic-workers-output.ts -->
```text
round 1: 3 written, 1 failed
round 2: 1 written, 0 failed
accepted=true rounds=2 peak=4
## api
- Orders return 409 on a duplicate idempotency key.
## billing
- Invoices show the tax rate per line.
## search
- Product search tolerates typos.
## web
- Checkout keeps the cart after a session timeout.
```

The test checks the five requests in order: `api`, `billing`, `search` and `web`, then `web` again. With every call refused, the run stops after three rounds with `accepted=false`, and `lastVerdict.observed` holds the vendor's error.

## Variations

<!-- tabs -->
<!-- tab: On OpenAI -->
> [!CAUTION]
> This calls the OpenAI API and bills your account: four calls, or more when a call fails.

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/elastic-workers.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
OPENAI_API_KEY="<your key>" node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs examples/docs/how-to/multi-agent/hma2/elastic-workers.ts
```
<!-- tab: Units that need their own planning -->
When each part needs a team that plans and checks its own work, use `runSocietyTree`: it runs one society per node, child teams at the same time and each parent after its children. With `verifyNode`, a rejected node can grow a helper sub-society that gets the reason. [Cookbook 49](../../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) runs a tree and an elastic crew side by side, and [RunSocietyTreeOptions](../../orchestration/society-options.md#runsocietytreeoptions) lists every option.
<!-- /tabs -->

<details><summary>Source</summary>

`runSocietyTree` (`packages/core/src/society-tree.ts:2434-2443`); child teams before their parent, at the same time (`packages/core/src/society-tree.ts:1780-1815`); `verifyNode` and the helper charter that carries the reason (`packages/core/src/society-tree.ts:908-926`, `packages/core/src/society-tree.ts:2118-2159`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `minMembers` repeats a short round's units as independent attempts; for different work, return more units.
> - Members run in this process, and the loop does not isolate what they write. A unit's `workspace` is a field you fill and your worker must honour.

## If something goes wrong

- **The run returns `rounds: 0` and no verdict.** `deadlineMs` is in the past: it is a point in time, such as `Date.now() + 60_000`, not `60_000`.
- **`lastVerdict.reason` is `elastic society stopped after 3 consecutive rounds where every member failed`.** Every worker failed three times in a row; `lastVerdict.observed` holds the first error, such as the vendor's `429`. Rounds follow each other with no pause, so a rate limit can trip the breaker within seconds. Back off inside `solveMember`, for example by waiting out the vendor's retry-after before you call again.
- **A round takes longer than its slowest worker.** It had more units than run at once, `maxConcurrent` (which defaults to `maxMembers`), so the rest ran in later waves; the `society_scale` event's `waves` says how many. Raise `maxConcurrent`, and `maxMembers` with it, if the machine and the vendor's rate limit allow it.

More errors are listed under [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md).

<details><summary>Source</summary>

`minMembers` and `workspace` (`packages/core/src/elastic-society.ts:44-52`, `packages/core/src/elastic-society.ts:118-128`), and the units a `minMembers` round repeats (`packages/core/src/elastic-society.ts:293-300`); rounds run back to back, with no delay (`packages/core/src/elastic-society.ts:263-492`); the deadline, the breaker and the units past `maxMembers`, each tested in `examples/docs/how-to/multi-agent/hma2/elastic-workers.test.ts:73-146`.

</details>

## Related

<!-- cards -->
- [Cookbook 49](../../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md): a society tree and an elastic crew.
- [Trees and elastic crews](../../orchestration/society.md#trees-and-elastic-crews): how both behave.
- [ElasticSocietyOptions](../../orchestration/society-options.md#elasticsocietyoptions): every option, with an example of each.
- [Verify a task tree](verify-a-task-tree.md): accept an answer only when an executed check passes.
<!-- /cards -->
