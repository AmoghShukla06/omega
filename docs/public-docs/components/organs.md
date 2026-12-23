# Organs
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk,cli -->

> **Experimental package surface:** `@omega/agent-harness`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

An organ watches the agent loop: it can add hints, restart stuck attempts, stop runs on bad data or check final answers. Read [Runtime and context](runtime-and-context.md) first.

<!-- glance -->
- **Import:** `import { RuntimeToolSkill, RuntimePressure, createContextRotDetector } from "@omega/core"`; profiles from `@omega/agent-harness`
- **Package:** `@omega/core` for the organs; `@omega/agent-harness` for profiles and `buildOrgans`
- **Evidence:** tested in CI against fixture responses
- **Run it:** `node scripts/docs/run-snippets.mjs --only components/organs`
- **Errors:** [Running agents](../help/troubleshooting/running-agents.md)
<!-- /glance -->

## Why organs exist

A tool loop repeats one failing call, rereads a result that has stopped changing, plans on an empty result, runs out of context, or says "done" too early. In a team every member can fail these ways. Each organ targets one failure:

- the context manager keeps a long run inside a bounded working set and restarts a stuck attempt from a brief;
- curiosity, pressure and embodied curiosity suggest a different approach when the agent repeats itself;
- tool skill remembers which tool calls fail and on which arguments, and the forge organs propose or build a missing tool;
- foraging searches the web when the agent seems unsure;
- the rot detector stops a run before the model plans on an empty or malformed result;
- the completion check accepts a final answer only when a check you choose passes.

Every organ is off unless you turn it on. Each one is an option of `runAgent` and `createOmega`, so every agent an app runs gets the app's organs, including each agent a handoff reaches. A profile turns on a tested set at once; the terminal agent and the benchmark agent build theirs from the same profiles.

The code calls task-tree hooks, status tools and four team and tool components organs; [Other uses of the word](organs-options.md#other-uses-of-the-word) lists them.

## When to use

- **An agent says "done" too early.** A check that reads the world sends it back ([smallest example](#smallest-working-example)).
- **An agent repeats one failing call.** Restart it from a brief ([Restart a stuck attempt](#restart-a-stuck-attempt)).
- **A tool returns empty or malformed data.** Stop before the agent plans on it ([Stop before planning on bad data](#stop-before-planning-on-bad-data)).
- **You want a tested set, not a choice per organ.** Turn on a profile ([Turn on a tested set](#turn-on-a-tested-set-profiles)).
- **A team of agents.** Organs run on every member ([Organs in a team](organs-patterns.md#organs-in-a-team)).

<details><summary>Source</summary>

Each linked example has a keyless test in CI that replays recorded vendor replies. The smallest example's `adversarialVerify` check runs on a real model in `examples/docs/components/organs/organs.live.test.ts`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/components/organs/organs.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI: the model deployed `billing@2.4.1`, answered, and the check returned `verified` after one call.

</details>

## When not to use

- **A short, supervised task.** Organs add model calls and checks you may not need; a plain [agent](agents.md) is enough.
- **A check you can write as code.** Run it yourself after the run, or as a [verification](verification.md) gate.
- **Change every call.** Use [middleware](middleware-and-wrappers.md).

## Every organ at a glance

The organs in the turn loop. "Extra model calls" counts calls beyond the agent's own:

<!-- table: filter -->
| Organ | Runtime option | Profile switch | Runs | What the model sees | Extra model calls |
| --- | --- | --- | --- | --- | --- |
| Context manager | `contextManager` | `contextManager` | Before every request; after every tool turn | A bounded working set; a fresh start from a brief; a stopped run | None, unless you add a model-backed port below |
| Metacognition gate | `RuntimeContextManager` `metacognition` | `contextManager.metacognition` | After a tool turn that shows trouble, once the transcript passes `engageMinTokens` | A confidence estimate that can trigger a fresh start | At most one per trouble turn, 6,000 characters, 6 s timeout |
| Admission gate | `RuntimeContextManager` `admissionGate` | `contextManager.admitToolResults` | On each tool result | A head-and-tail excerpt with an id to expand | None |
| Brief synthesizer | `RuntimeContextManager` `briefSynthesizer` | none | On a fresh start | A brief written by a model | One per fresh start |
| Compaction | `RuntimeContextManager` `transcriptSummarizer` | none | When the prompt passes `compactAtTokenFraction` | Older turns folded into one progress summary | Your summarizer's, once per compaction |
| Relevance judge and chunker | `RuntimeContextManager` `ports` | none | Before each request, above `engageMinTokens` when it is set | Older messages kept, summarized into one `[CHUNK]`, or dropped | Model-backed: one per judged message, and one per chunk |
| Semantic distiller | `RuntimeContextManager` `executorHandles.distiller` | none | On a consolidation | Nothing directly: lessons distilled from the run's episodes | Model-backed: one per consolidation |
| Goal stack | `RuntimeContextManager` `goalStack` | none | Before every request | `[GOAL STACK]` with the open subgoals, and the `omega_subgoal` tool | None |
| Curiosity | `curiosity` | `curiosity` | After each tool turn | `[CURIOSITY]`: try another approach | None |
| Pressure | `pressure` | `pressure` | After each tool turn | `[PRESSURE]`: change the kind of action, narrow the goal, or compress | None |
| Tool skill | `toolSkill` | `toolSkill` | Before each request; after each tool call | `[TOOL-SKILL]`: a tool that tends to fail, on which arguments | None |
| Forge hints | `toolForge` | `toolForgeHints` | After a tool's second failure | `[TOOL-FORGE]`: a proposed helper tool, not built | None |
| Forge engine | `toolForgeEngine` | `toolForgeEngine` | When the model calls `forge_tool`, or `improve_tool` (offered only with `selfHeal`, `health` and a store) | A new tool, offered from the next turn once its own tests pass, and from the first request of every later run | One to write the tool, one more per failed round with a model-backed `diagnose`: at most 4 per forge by default |
| Embodiment | `embodiment` | `embodiment` | Before each request; after each turn | Lessons recalled from earlier turns, across runs when the instance is shared | None |
| Embodied curiosity | `createEmbodimentProfile` `curiosity` | `embodiedCuriosity` | Before a request, after turns with no new information | `[CREATIVITY]`: the subgoal most likely to make progress | None |
| Foraging | `foraging` | `foraging` | After a turn with low estimated confidence, such as one that repeats the previous tool calls | `[RESEARCH]`: web results, ranked when a relevance judge is set | One search per forage; a relevance judge adds one per result, `metacognition` one per turn |
| Rot detector | `rotDetector` | `rotDetector` | After each tool result | Nothing: the run stops or pauses first | None |
| Completion check | `adversarialVerify` | `adversarialVerify` | On each final answer (the model skeptic: each one its `eligibility` admits) | `[ADVERSARIAL-VERIFY]` with the flaw, then another turn | Your verifier: none; model skeptic: one per answer it judges; executed checks: one or two per run, more while the set stays incomplete, plus sandbox runs |
| Dual process | `dualProcess` | none | Each model call | The answer of a fast or a slow executor | Your executors replace the agent's provider |

The organs outside the turn loop take your records and return a decision or a proposal:

<!-- table: filter -->
| Organ | API | What it decides | Model calls |
| --- | --- | --- | --- |
| Body cycle | `runBodyCycle`, `withBodyCycle` | Whether a turn may run: survival pressure, entropy, curiosity goals, dual process, self-efficacy and the bias guard in one check | Only in your fast and slow ports |
| Survival pressure | `assessSurvival`, `selectSurvivors`, `reproduceSurvivor` | Which agents, skills or strategies to keep, cull or copy | None |
| Entropy | `assessKnowledgeDisorder` | How stale or contradicted your knowledge is | None |
| Curiosity goals | `detectKnowledgeGaps`, `generateCuriosityGoals` | Which gap is worth closing next | None |
| Self-efficacy | `assessSolvability`, `recommendPersistence` | Persist, persist cautiously, or stop | None |
| Bias guard | `detectBiases`, `createBiasGuard` | Whether a conclusion shows confirmation, anchoring, availability, sunk-cost or groupthink bias | None |
| Mentorship | `selectTeacher`, `designCurriculum`, `distillLesson` | Who teaches an ability, in which lessons, and the skill it becomes | None |
| Social learning | `distillFromPeerTrace` | A skill proposal from a peer's successful trace | None |
| Collective knowledge | `createCollectiveKnowledgeLedger` | A shared, cited ledger of lessons and mistakes | None |
| Lifetimes | `carryForward`, `nextLife`, `lifetimeImprovement` | What one run cycle hands the next, and whether the curve rises | None |
| Imagination | `imagine`, `conjectureToExperimentVariant` | Conjectures worth testing | None |
| Experiment | `runExperiment` | Which variant beats the baseline | Only in your evaluator |
| Discovery loop | `runDiscoveryLoop` | Gap, conjectures and experiment, as one proposal | Only in your evaluator |
| Relevance | `rankRelevance`, `selectToInvest` | What to put in a context budget | None |
| Intrinsic curiosity | `createIntrinsicCuriosityEngine` | Where learning progress is; `RuntimeCuriosity` runs it in the loop | None |
| Embodied learning | `createEmbodiedLearningLoop` | Which task outcomes become lessons; `embodiment` runs it | None |
| Failure memory | `failureMemoryFromToolResult`, `lessonsFromToolResults` | Which tool results become lessons to avoid or reuse | None |
| Failure-case distiller | `distillFailures` | Which failed tasks become seed lessons for the next run | None |
| Sleep daemon | `createSleepDaemon`, `runSleepDaemon` | When a memory consolidation pass is due, on a schedule | None |
| Organ admission | `admitOrgan` | Whether a new organ is registered, from its own executed checks | None |

[Organ options](organs-options.md) documents every setting of each organ, and each library organ.

<details><summary>Source</summary>

The runtime options (`packages/core/src/runtime.ts:1918`, `packages/core/src/runtime.ts:2000`, `packages/core/src/runtime.ts:2018`, `packages/core/src/runtime.ts:2038`, `packages/core/src/runtime.ts:2028`, `packages/core/src/runtime.ts:2037`, `packages/core/src/runtime.ts:2053`, `packages/core/src/runtime.ts:2073`, `packages/core/src/runtime.ts:2083`, `packages/core/src/runtime.ts:2085`, `packages/core/src/runtime.ts:2103`). The profile switches and their costs (`packages/agent-harness/src/agent/profiles.ts:27-182`, `packages/agent-harness/src/agent/organs.ts:1-9`). The metacognition bounds (`packages/core/src/metacognition-payload.ts:23`, `packages/core/src/metacognition-gate.ts:55`). The context manager's other ports and its goal stack (`packages/core/src/runtime-context-manager.ts:157-178`, `packages/core/src/runtime-context-manager.ts:238-246`). A forge writes the tool once and diagnoses each failed round before the last (`packages/core/src/tool-forge-loop.ts:452-469`, `packages/core/src/tool-forge-loop.ts:607-619`). Foraging's estimate is 0.7 after new results, 0.2 after a repeated call and 0.45 otherwise (`packages/core/src/runtime.ts:9401-9407`); its model confidence check runs every turn, and its relevance judge once per result; without a judge the results keep the engine's order (`packages/core/src/runtime-foraging.ts:211-229`, `packages/core/src/runtime-foraging.ts:246-259`). Embodiment's episodes live on the instance (`packages/core/src/embodiment-profile.ts:416-418`). The executed checks are written by one model call per run and reused across repairs, and a second call repairs an incomplete set (`packages/core/src/spec-grounded-verify.ts:2316-2338`, `packages/core/src/spec-grounded-verify.ts:2916-2948`). The library organs' own contracts (`packages/core/src/body-cycle.ts:53-73`, `packages/core/src/organ-admission.ts:1-19`).

</details>

## Smallest working example

Here the agent claims a deploy it did not run, and a check that reads the world, not the answer, sends it back:

<!-- include: examples/docs/components/organs/smallest-example.ts#L4-L50 -->
```ts
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  runAgent,
  tool,
  type AdversarialVerifier
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const live = new Set<string>();
  const deploy = tool({
    name: "deploy",
    description: "Deploy one version of a service.",
    inputSchema: { service: "string", version: "string" },
    execute: ({ service, version }: { service: string; version: string }) => {
      live.add(`${service}@${version}`);
      return { deployed: `${service}@${version}` };
    }
  });

  const isLive: AdversarialVerifier = { // (1)
    verify: async () =>
      live.has("billing@2.4.1")
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: "likely_wrong",
            accept: false,
            refutation: "billing@2.4.1 is not live."
          }
  };

  const result = await runAgent(
    {
      name: "Release",
      instructions: "Deploy what you are asked to, then confirm in one sentence.",
      model,
      tools: [deploy]
    },
    "Deploy billing 2.4.1.",
    { adversarialVerify: { verifier: isLive, maxRetries: 1 } } // (2)
  );
  const check = result.metadata?.adversarialVerification as { status: string } | undefined;
  console.log(`live:   ${[...live].join(", ")}`);
  console.log(`answer: ${result.content}`);
  console.log(`check:  ${check?.status}`);
  return result;
}
```

<!-- annotations -->
1. A verifier is any object with a `verify` method. This one reads what the tools changed, so the agent cannot talk its way past it.
2. The organ: the run accepts a final answer only when `isLive` accepts it, with one repair turn.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/organs/smallest-example-output.ts -->
```text
live:   billing@2.4.1
answer: billing 2.4.1 is deployed and live.
check:  verified
```

The recorded model first answers "Done: billing 2.4.1 is live." without calling `deploy`. The check refutes it, the runtime sends the refutation back as an `[ADVERSARIAL-VERIFY]` message, and the model deploys and answers again. The caller does not see the first answer, and `result.metadata.adversarialVerification` records `verified`.

> [!CAUTION]
> The command below calls Gemini on Vertex AI and bills your Google Cloud project.

The check runs on a real model in a live test. It needs a Vertex AI service-account key file:

<!-- verified-by: examples/docs/components/organs/organs.live.test.ts -->
```text
Not run by CI:
OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> \
  node --import tsx --test examples/docs/components/organs/organs.live.test.ts
```

<!-- verified-by: examples/docs/components/organs/organs.live.test.ts -->
```text title="Not run by CI: recorded run on Gemini 3.5 Flash (yours will differ)"
# model: Gemini 3.5 Flash on Vertex AI
# live:   billing@2.4.1
# answer: I have successfully deployed version 2.4.1 of the billing service.
# check:  verified after 1 check(s)
# pass 1
```

## Options

Each organ is one option of `OmegaRuntimeOptions`, which `runAgent(agent, input, options)` and `createOmega(options)` accept. Build the organ, then pass it:

| Organ | Build it with | Its settings |
| --- | --- | --- |
| Context manager, metacognition, admission gate, brief | `new RuntimeContextManager(options)` | [RuntimeContextManagerOptions](context-engineering.md#runtimecontextmanageroptions) |
| Curiosity | `new RuntimeCuriosity(options)` | [RuntimeCuriosityOptions](runtime-and-context-options.md#runtimecuriosityoptions) |
| Pressure | `new RuntimePressure(options)` | [RuntimePressureOptions](runtime-and-context-options.md#runtimepressureoptions) |
| Tool skill | `new RuntimeToolSkill(options)` | [RuntimeToolSkillOptions](runtime-and-context-options.md#runtimetoolskilloptions); [Tool forge options](tool-forge-options.md#runtimetoolskilloptions) |
| Forge hints | `createEmbodiedToolLoop(tools)` | [The tool library](runtime-and-context-options.md#the-tool-library-recommendoptions-proposetoolforgapoptions-and-proposetoolimprovementoptions); [Tool forge and tool memory](tool-forge.md) |
| Forge engine | `new RuntimeToolForge(options)` | [RuntimeToolForgeOptions](tool-forge-options.md#runtimetoolforgeoptions); [Tool forge and tool memory](tool-forge.md) |
| Foraging | `new RuntimeForaging(options)` | [RuntimeForagingOptions](runtime-and-context-options.md#runtimeforagingoptions) |
| Embodiment, embodied curiosity | `createEmbodimentProfile(options)` | [EmbodimentProfileOptions](runtime-and-context-options.md#embodimentprofileoptions) |
| Rot detector | `createContextRotDetector(options)` | [ContextRotDetectorOptions](agents-options.md#contextrotdetectoroptions) |
| Completion check | an object with `verify`, or `createModelAdversarialVerifier(options)` | [Verification](runtime-and-context-options.md#verification-adversarialverify-and-executedverifiertaskeligibility); the verifier library: [Verification](verification.md) |
| Dual process | `{ deriveSignal, fast, slow, verify }` | [dualProcess](runtime-and-context-options.md#adaptive-helpers-dualprocess) |

A profile names the same organs as switches. `buildOrgans({ organs, provider })` turns the switches into the options above:

<!-- fields: OrganToggles -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sideCallCaching` | `boolean` \| `SideCallCachingConfig` | No | — | Default on (`false` opts out): mark the side calls' stable prefix for the prompt cache, size their output allowance to what each needs, and stop them at a per-run budget. A side call is its own request and shares no prefix with the agent's, and a refused call fails the way a failed one does (the monitor reads as low confidence, the skeptic as unavailable). |
| `contextManager` | `false` \| [`ContextManagerConfig`](benchmarking-options.md#contextmanagerconfig) | Yes | — | — |
| `curiosity` | `false` \| `{ baseSeed: number }` | Yes | — | — |
| `toolSkill` | `boolean` | Yes | — | — |
| `toolForgeHints` | `boolean` | Yes | — | Advisory forge-hint loop (proposes tools after repeated failures; zero model cost). |
| `toolForgeEngine` | `false` \| [`ToolForgeEngineConfig`](benchmarking-options.md#toolforgeengineconfig) | Yes | — | EXECUTABLE forge_tool engine (model can create + attach real tools mid-run). |
| `foraging` | `false` \| [`ForagingConfig`](benchmarking-options.md#foragingconfig) | Yes | — | — |
| `pressure` | `boolean` | Yes | — | — |
| `embodiment` | `boolean` | Yes | — | — |
| `embodiedCuriosity` | `boolean` | Yes | — | Embodied-curiosity stall detection layered on the `embodiment` component (requires `embodiment: true` — a no-op otherwise). Zero extra model calls: a pure, deterministic ranking over progress signals the runtime already collects. When a turn sequence shows no new information for `stallWindowTurns` consecutive turns, proposes the highest-information-gain alternative subgoal as a transient hint. Absent or false: no stall detection. |
| `rotDetector` | `boolean` | Yes | — | — |
| `adversarialVerify` | `false` \| [`ModelSkepticAdversarialVerifyConfig`](benchmarking-options.md#modelskepticadversarialverifyconfig) \| [`ExecutedSpecAdversarialVerifyConfig`](benchmarking-options.md#executedspecadversarialverifyconfig) | Yes | — | — |

<!-- /fields -->

`sideCallCaching` is on unless set to `false`. It marks the stable prefix of the organs' side calls for the prompt cache, sizes each side call's output allowance to what it needs, and stops the calls at a per-run budget. Pass a `SideCallCachingConfig` to tune those limits.

- `contextManager` takes `metacognition`, `engageMinTokens`, `windowMax` and `admitToolResults`; `curiosity` takes a `baseSeed`.
- `toolSkill`, `toolForgeHints`, `pressure`, `embodiment`, `embodiedCuriosity` and `rotDetector` are on or off. `embodiedCuriosity` does nothing without `embodiment`.
- `toolForgeEngine` takes `maxForgesPerRun`, and `foraging` takes `maxForagesPerRun` and `relevanceJudge`.
- `adversarialVerify` takes `maxRetries`, in `model_skeptic` mode also `eligibility` and `compactVerdict`, and in `executed_spec` mode also `onError` and `isolationUnavailable`.

[Organ options](organs-options.md) explains each setting and the profiles; [OrganToggles](benchmarking-options.md#organtoggles) has each switch's own table.

<details><summary>Source</summary>

How `buildOrgans` builds each organ from its switch (`packages/agent-harness/src/agent/organs.ts:139-283`).

</details>

### Turn on a tested set: profiles

A profile sets every organ at once:

- `fullProfile()` turns all of them on, and `leanProfile()` turns all of them off;
- `alphaParityProfile()` is the set the terminal agent runs;
- `societyProfile()` is the full set plus a society;
- `ablate(profile, organ)` turns one off, and `resolveProfile("full~no-foraging")` does the same from an id.

<!-- include: examples/docs/components/organs/profiles.ts#L4-L43 -->
```ts
import { createProviderFromModel, resolveSurfaceOrganPosture, runAgent } from "@omega/core";
import {
  ablate,
  buildOrgans,
  fullProfile,
  resolveProfile,
  type HarnessProfile
} from "@omega/agent-harness";

export function organsFor(profile: HarnessProfile, model: string) {
  const provider = createProviderFromModel(model); // (1)
  return buildOrgans({ organs: profile.organs, provider });
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const lines: string[] = [];
  for (const id of ["lean", "alpha-parity-v1", "full", "full~no-foraging~no-toolForgeEngine"]) {
    const built = Object.keys(organsFor(resolveProfile(id), model)).sort(); // (2)
    lines.push(`${id}: ${built.join(", ") || "none"}`);
  }

  const profile = ablate(ablate(fullProfile(), "foraging"), "toolForgeEngine"); // (3)
  const result = await runAgent(
    { name: "Support", instructions: "Answer in one sentence.", model },
    "Which plan includes SSO?",
    { ...organsFor(profile, model) } // (4)
  );
  const check = result.metadata?.adversarialVerification as { status: string } | undefined;
  lines.push(`answer: ${result.content} (check: ${check?.status})`);

  const posture = resolveSurfaceOrganPosture({ // (5)
    args: ["--organs=lean"],
    env: { OMEGA_AGENT_LOOP_ORGANS: "flagship" },
    surfaceDefault: "flagship",
    surfaceDefaultReason: "this service builds every organ unless asked not to"
  });
  lines.push(`posture: ${posture.posture}, decided by ${posture.source}`);
  for (const line of lines) console.log(line);
  return { lines, result };
}
```

<!-- annotations -->
1. Every organ that calls a model calls this provider, so it works with any vendor and shares its budget.
2. The organs each profile builds.
3. Full, without web research and the forge engine.
4. The built organs are ordinary runtime options.
5. The rule a surface uses to decide whether to build the organs at all.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/organs/profiles-output.ts -->
```text
lean: sideCalls
alpha-parity-v1: adversarialVerify, contextManager, curiosity, embodiment, pressure, rotDetector, sideCalls, toolSkill
full: adversarialVerify, contextManager, curiosity, embodiment, foraging, pressure, rotDetector, sideCalls, toolForge, toolForgeEngine, toolSkill
full~no-foraging~no-toolForgeEngine: adversarialVerify, contextManager, curiosity, embodiment, pressure, rotDetector, sideCalls, toolSkill
answer: SSO is in the Business plan. (check: verified)
posture: lean, decided by flag
```

The full set made one extra model call: its completion check is a model skeptic, whose recorded reply accepts the answer. Each surface builds organs this way:

- **The terminal agent**, `omega chat`, builds the `alpha-parity-v1` set on every start. `--lean` or `--organs=lean` builds none, and `--forge-tools` adds the forge engine, whose tools run as `node` subprocesses without the chat's environment ([Tool forge](tool-forge.md)).
- **The benchmark agent**, `createHarnessAgent`, builds a fresh set from its profile for every task, so nothing learned leaks between tasks ([Benchmarking](../production/benchmarking.md)).
- **A society.** With `societyProfile()` the benchmark agent runs a task as a society, flat or, with `society.mode: "verified"`, a proof-gated tree. Every member runs through the same runner, with its own fresh full set.
- **Posture.** `--organs=lean|flagship` wins over `OMEGA_AGENT_LOOP_ORGANS`, which wins over the surface's default, and each surface records which rule decided ([Posture](organs-options.md#posture), [Surface parity](organs-options.md#surface-parity)).

<details><summary>Source</summary>

The profiles (`packages/agent-harness/src/agent/profiles.ts:370-497`). The composition the local, managed and benchmark runtimes share (`packages/agent-harness/src/agent/runtime-composition.ts:22-24`). The chat's organs (`packages/cli/src/chat/omega-runtime.ts:219`, `packages/cli/src/chat/omega-runtime.ts:293-312`) and the forge flag (`packages/cli/src/chat/omega-runtime.ts:462-464`, `packages/cli/src/chat/omega-runtime.ts:1078-1091`). A fresh set per task (`packages/agent-harness/src/agent/create-harness-agent.ts:5-8`), and society members run through that runner (`packages/agent-harness/src/agent/create-harness-agent.ts:792-827`, `packages/agent-harness/src/agent/society.ts:1-9`). The posture rule (`packages/core/src/surface-organ-posture.ts:20-45`).

</details>

## How organs run in a turn

One turn visits the organs in a fixed order:

```mermaid title="Where each organ runs in one turn"
flowchart TD
  A["Assemble the request<br/>context manager"] --> B["Add hints<br/>embodiment, forge hints, curiosity, foraging, pressure, tool skill"]
  B --> C["Model call<br/>dual process routes it"]
  C -->|tool calls| D["Run the tools<br/>approvals apply"]
  D --> E{"Rot detector<br/>empty or malformed result?"}
  E -->|halt or pause| X[Run stops]:::warn
  E -->|no| F["Review the turn<br/>context manager: continue, compact, fresh start or stop"]
  F --> G["Learn from the turn<br/>curiosity, foraging, pressure, tool skill"]
  G --> A
  C -->|final answer| H{"Completion check"}
  H -->|refuted| A
  H -->|accepted| I[Answer]:::ok
```

Before the request, the runtime appends the hints in this order: `[CREATIVITY]`, `[TOOL-FORGE]`, `[CURIOSITY]`, `[RESEARCH]`, `[PRESSURE]`, `[TOOL-SKILL]`. Each is a system message. On a route that keeps turn hints, such as the `openai:` route of this example or Anthropic with prompt caching on, a hint stays in the conversation where it was shown, so later requests carry it too; the output below lists the hints each request added. On other routes, or with the agent's `promptCaching: false`, a hint goes on that one request only. The completion check's `[ADVERSARIAL-VERIFY]` message stays in the conversation on every route, so the agent keeps the reason on later turns.

This run turns on every hint organ at once. The agent polls a rollout that times out twice, then reports `pending` four times, then `live`:

<!-- include: examples/docs/components/organs/turn-order.ts#L19-L50 -->
```ts
export function organs(): RunAgentOptions { // (1)
  return {
    curiosity: new RuntimeCuriosity({ baseSeed: 7 }),
    pressure: new RuntimePressure(),
    toolSkill: new RuntimeToolSkill(),
    toolForge: createEmbodiedToolLoop(),
    foraging: new RuntimeForaging({
      searchPort: {
        id: "status-pages",
        search: async () => [
          { title: "Status API", url: "https://status.example.com/api", snippet: "Use region=eu" }
        ]
      },
      maxForagesPerRun: 1
    }),
    embodiment: createEmbodimentProfile({
      enabled: true,
      curiosity: { stallWindowTurns: 3, noProgressThreshold: 0.1 } // (2)
    })!,
    contextManager: new RuntimeContextManager({
      windowMax: 100_000,
      thresholds: {
        compactAtTokenFraction: 0.8,
        consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 10, // (3)
        stallTurns: 10,
        maxFreshStarts: 1
      }
    }),
    rotDetector: createContextRotDetector()
  };
}
```

<!-- annotations -->
1. A function that builds a fresh set, so each run starts with its counters at zero.
2. Embodied curiosity: after three turns with no new information, suggest another subgoal.
3. High thresholds keep the context manager from restarting this run.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/organs/turn-order-output.ts -->
```text
request 1: -
request 2: [CURIOSITY]
request 3: [TOOL-FORGE] [CURIOSITY] [RESEARCH] [PRESSURE]
request 4: [CURIOSITY] [TOOL-SKILL]
request 5: [CURIOSITY] [TOOL-SKILL]
request 6: [CURIOSITY]
request 7: [CREATIVITY] [CURIOSITY]
request 8: [CURIOSITY]
trace: context.assembled, embodiment.recalled, tool_skill.recalled, embodiment.remembered, context.reviewed, curiosity.observed, foraging.researched, pressure.observed, tool_forge.proposed, embodiment.exploration_proposed
answer: Rollout checkout-42 is live.
```

Curiosity reacts to the first repeat, the forge hint, foraging and pressure to the second failure, tool skill once it has three outcomes, and embodied curiosity after three `pending` results in a row.

<details><summary>Source</summary>

Before the request (`packages/core/src/runtime.ts:4998-5235`); after the tool calls: forge adoption, embodiment, forge hints and the rot detector (`packages/core/src/runtime.ts:9307-9470`), the context review (`packages/core/src/runtime.ts:9172-9354`), then curiosity, foraging, pressure and tool skill (`packages/core/src/runtime.ts:9356-9496`). The completion check's message joins the conversation (`packages/core/src/runtime.ts:3547-3560`).

</details>

## Restart a stuck attempt

The context manager watches for an agent that repeats one call or stops making progress. At `stuckRepeatCount` repeats it drops the attempt's raw turns and restarts from a brief, at most `maxFreshStarts` times; after that it stops the run:

<!-- include: examples/docs/components/organs/fresh-start.ts#L12-L40 -->
```ts
export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const searchDocs = tool({
    name: "search_docs",
    description: "Search the help centre.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: ({ query }: { query: string }) =>
      query.includes("returns") ? { hits: ["Refunds: 30 days from delivery."] } : { hits: [] }
  });
  const trace = new InMemoryTraceSink();
  const result: RunOutput = await runAgent(
    { name: "Support", instructions: "Answer from the docs.", model, tools: [searchDocs] },
    "How long is the refund window?",
    {
      trace,
      contextManager: new RuntimeContextManager({
        windowMax: 100_000, // (1)
        thresholds: {
          compactAtTokenFraction: 0.8,
          consolidateAtEpisodicPressure: 1_000_000,
          stuckRepeatCount: 3, // (2)
          stallTurns: 6,
          maxFreshStarts: 1 // (3)
        }
      })
    }
  );
  return { result, trace };
}
```

<!-- annotations -->
1. The token window the working set must fit.
2. Three identical calls in a row count as stuck.
3. One fresh start per run; the next time the agent is stuck, the run stops.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/organs/fresh-start-output.ts -->
```text
tool results per request: 0 1 2 0 1
request 4 starts: ANCHOR:GOAL FRESH-START KEY FACTS NEW APPROACH
answer: Refunds are accepted for 30 days from delivery.
stuck again: context.fresh_start, context.escalated
answer: ""
reason: Tool 'search_docs:{"query":"refund window"}' repeated 3 times; fresh-start cap exhausted (1/1) — escalating to human/parent to avoid infinite loop.
```

In the first run the fourth request carries no tool results, only the brief: the goal, the key facts and the reason the attempt was abandoned. The recorded agent then searches differently and answers. In the second run it repeats itself after the fresh start too, and the run stops with an empty answer. [Context engineering](context-engineering.md#keep-long-runs-bounded) covers compaction, the working set and the metacognition gate.

<details><summary>Source</summary>

The fresh start resets the forge-hint counters and the goal stack (`packages/core/src/runtime.ts:9276-9286`); an escalation stops the loop (`packages/core/src/runtime.ts:9345-9352`).

</details>

## Stop before planning on bad data

The rot detector reads each tool result before the next model call. A result that reports success but is empty, or breaks the tool's declared `outputSchema`, stops an unattended run for review and pauses an interactive one:

<!-- include: examples/docs/components/organs/rot.ts#L5-L25 -->
```ts
export async function main(
  rotDetector: RotDetector = createContextRotDetector(), // (1)
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini"
) {
  const salesReport = tool({
    name: "sales_report",
    description: "Read last week's sales rows.",
    inputSchema: { region: "string" },
    annotations: { readOnly: true },
    execute: () => [] // (2)
  });
  const result = await runAgent(
    { name: "Analyst", instructions: "Summarise the report.", model, tools: [salesReport] },
    "How did EMEA do last week?",
    { rotDetector }
  );
  const signal = result.contextRot?.[0];
  console.log(`signal: ${signal?.kind} on ${signal?.toolName}, disposition ${signal?.disposition}`);
  console.log(`answer: ${JSON.stringify(result.content)}`);
  return result;
}
```

<!-- annotations -->
1. Unattended by default: `halt_needs_review`. `interactive: true` gives `pause`, and a `dispositions` entry of `continue_logged` records the signal and lets the run go on.
2. A report that says it worked and returns no rows.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/organs/rot-output.ts -->
```text
signal: empty_result_consumed on sales_report, disposition halt_needs_review
answer: ""
```

The model is not asked to summarise an empty report. `result.contextRot` lists each signal.

## Remember how tools behave

- **Tool skill** learns, per tool and argument set, which calls fail, and after a failure followed by a success names the fix. A shared instance keeps it, as the team example below shows.
- **The forge hint** proposes a helper tool after a tool fails twice, as a hint only.
- **The forge engine** adopts a tool the model writes only when its own tests pass ([Tool forge and tool memory](tool-forge.md)).

For team setups and using organs outside the loop, see [Organs in teams and outside the loop](organs-patterns.md).

## How organs work together

- **A fresh start resets the loop's trackers.** The forge-hint counts, the repeat and progress counters and the goal stack start again; the organs' own instances keep what they learned.
- **The rot detector and handoffs come first.** A halted run skips the context review, and a turn that hands off ends before the completion check. In a handoff team only the final agent's answer is checked.
- **Organs do not call your tools.** Every tool call is the model's and goes through approvals, and a refused call is a failed outcome the other organs see. Two organs act outside that gate. Foraging sends a query to a web search engine and reads result pages. The forge engine runs a forged tool's tests in your process, and `forge_tool` is `risk: "medium"`, so it asks for no approval at the default threshold ([Tool forge](tool-forge.md)).
- **State lives on the instance.** Share an instance, as the incident desk shares tool skill, when what it learned should carry; build a fresh set when the caps should restart.
- **Hard budgets.** A block-mode spend budget refuses `dualProcess`. It refuses the context manager, forge engine, foraging and completion check too, unless you wrapped the agent's provider with `createSpendBudgetedModelProvider` so their calls share its ledger.
- **Per-run opt-outs.** Three run options turn parts off for one run ([Per-run opt-outs](organs-options.md#per-run-opt-outs)).

<details><summary>Source</summary>

The budget refusals (`packages/core/src/runtime.ts:3251-3275`). The handoff and rot exits come before the context review (`packages/core/src/runtime.ts:9503-9525`). Foraging's query and page reads go straight to its ports (`packages/core/src/runtime.ts:9779-9785`, `packages/core/src/runtime-foraging.ts:156`, `packages/core/src/runtime-foraging.ts:186-194`). A forged tool's tests run in process (`packages/core/src/forge-compile.ts:28-58`), and `forge_tool` is below the default threshold (`packages/core/src/forge-tool.ts:111-119`, `packages/core/src/runtime.ts:1844-1851`).

</details>

## How it behaves under failure

- **An organ error does not stop the run.** Tool skill and foraging do not throw into the loop; a failed search is skipped. A metacognition call that times out falls back to the estimate without a model, and `context.reviewed` records `fokSource`.
- **An escalation ends the run without an error.** The answer is the last turn's text, usually empty; the reason is on the `context.escalated` trace event.
- **A halted run carries its signals.** `result.contextRot` lists each rot signal and its disposition.
- **A refuted answer is delivered with its receipt, or the run throws.** After `maxRetries` repairs the run returns the answer with a `refuted` receipt (`exhaustion: "deliver_refuted"`, the default). Under `exhaustion: "fail_closed"`, and by default for a `kind: "executed"` verifier, it throws `AdversarialVerificationExhaustedError`. [Completion check outcomes](organs-options.md#completion-check-outcomes) covers continuing on a refuted answer, failed checks and unchecked answers.
- **A run keeps working on a refuted answer.** By default (`continueOnRefutation: { maxContinuations: 2 }`; set `n` to change it; `false` or `{ maxContinuations: 0 }` turns it off) on an injected verifier (the profiles' `organs.adversarialVerify`), a refuted answer whose repairs are spent goes back to work up to `n` more times before it is delivered `refuted`. Each continuation is traced as `model.adversarial_verify.exhausted` (`resolution: "refuted"`, `delivery: "continued"`) followed by `model.adversarial_verify.continued`; the final delivered one keeps `delivery: "delivered_refuted"`. It follows the skeptic's refutation and also a completion claim the run's executed evidence contradicts, which the runtime refutes itself. It spends the run's own turns and model calls and continues only while another of each is left and the signal is not cancelled. A spend-budget refusal or a cancelled signal during a continuation ends the run with that error, not with the refuted answer. It is on in every profile unless the profile sets `maxContinuations: 0` (and off under an explicit `maxRetries: 0`), and it does not apply to `fail_closed`, to an executed-spec verifier, to an `abstained` answer, to a `repair: "none"` verdict or to a finalization turn.
- **The verdict is on the result.** `result.verificationVerdict` is `verified`, `refuted` or `unverified` when a verifier was active. It does not change the outcome: a `refuted` answer still completes. [Completion check outcomes](organs-options.md#completion-check-outcomes) defines each value.
- **Configuration errors throw before any model call.** `resolveProfile` throws on an unknown organ, `buildOrgans` throws when a caller contradicts a profile's `isolationUnavailable`, an unknown `OMEGA_AGENT_LOOP_ORGANS` value throws, and a blocked budget throws `OmegaSpendBudgetExceededError`.

<details><summary>Source</summary>

Fail-soft organs (`packages/core/src/runtime-tool-skill.ts:377-440`, `packages/core/src/runtime-foraging.ts:125-153`); the skeptic, wrapped in its eligibility gate, blocks on error (`packages/agent-harness/src/agent/organs.ts:262-269`); exhaustion (`packages/core/src/runtime.ts:3448-3503`); the `declined` and `abstained` receipts (`packages/core/src/runtime.ts:3286-3298`, `packages/core/src/runtime.ts:3480-3487`); the declared policy wins (`packages/agent-harness/src/agent/organs.ts:292-302`).

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - Organs are off unless you pass them: `runAgent` and `createOmega` run none by default.
>
> - `maxForagesPerRun` and `maxFreshStarts` count per instance, not per run.
>
>   An instance shared across runs shares its cap.
>
>   `maxForgesPerRun` starts again at each run.
>
> - An escalated run returns the last turn's text, usually empty, and no error; only the `context.escalated` trace event says why.
>
> - Foraging sends up to 400 characters of the model's last reply, or the goal, to a web search engine and reads up to three result pages, with no approval.
>
>   Its engine under `buildOrgans` falls back to DuckDuckGo, which needs no key, so `fullProfile()` and `societyProfile()` can reach the network with no setup.
>
> - The `executed_spec` completion check needs a sandbox that can make isolated attempts, such as Docker; CI does not run it.
>
> - The terminal agent's completion check runs only in an interactive terminal; `omega chat --json` builds the organs without it ([Organ options](organs-options.md#the-terminal-agents-completion-check)).
>
> - In the turn loop the rot detector checks empty results and declared output schemas only: the runtime passes no arguments, so `dangling_reference` does not fire there.
>
> - The library organs return proposals and decisions and apply nothing.
>
>   The loop runs them only through `RuntimeCuriosity`, the embodiment profile and a turn you wrap with `withBodyCycle`.
>
<details><summary>Source</summary>

Foraging's query and page reads (`packages/core/src/runtime.ts:9779-9785`, `packages/core/src/runtime-foraging.ts:156`, `packages/core/src/runtime-foraging.ts:186-194`). The ports `buildOrgans` sets (`packages/agent-harness/src/agent/organs.ts:200-220`) and the engine choice (`packages/core/src/web-search-providers.ts:727-780`). The full profile turns foraging on, and the society profile extends it (`packages/agent-harness/src/agent/profiles.ts:370-395`, `packages/agent-harness/src/agent/profiles.ts:495-497`).

</details>

## Related

<!-- cards -->
- [Organ options](organs-options.md): every organ's settings, and the library organs.
- [Context engineering](context-engineering.md): the context manager's working set, compaction and metacognition gate.
- [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md): lifecycle hooks that observe, advise or gate each node of a tree.
- [Tool forge and tool memory](tool-forge.md): the forge engine, and what an agent keeps about its tools across runs.
- [Self-improvement](../production/self-improvement.md): what an agent learns across runs.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Runtime options](runtime-and-context-options.md): every other runtime option, next to the organ options.
- [Approvals and human in the loop](approvals-and-hitl.md): the gate every tool call passes, with or without organs.
- [Benchmarking](../production/benchmarking.md): measure what each organ is worth with `ablate`.
<!-- /cards -->
