# Build an agent from a brief
<!-- page: type=how-to status=ready backed-by=examples/docs/gaps/gap-work/brief evidence=ci applies-to=sdk -->

Turn one paragraph describing an agent into a runnable app with its first-run eval suite and rehearsal, and get one readiness verdict.

## When to use

- **You know what the agent should do, in a paragraph,** and want a working start ([steps](#steps)).
- **You need a readiness verdict** before handing an agent on ([Decide whether it is ready](#decide-whether-it-is-ready)).
- **A connector kit should become a personal agent** ([Run a personal agent](run-a-personal-agent.md)).

## When not to use

- **You already know the spec.** Write it directly ([Define agents in Markdown](define-agents-in-markdown.md), [Define an agent in files](define-an-agent-in-files.md)).
- **You need a full eval suite for release.** The first-run suite is a start ([Write an eval suite](../production/write-an-eval-suite.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Agents](../../components/agents.md) and [Evals](../../production/evals.md). No key: the example runs on `echo`, Omega's built-in offline model, which answers `Echo:` and the question.

## Steps

<!-- steps -->
### Write the brief and read the plan

`createAgentBuilderPlanFromBrief` reads the brief and builds a plan with no model call: a category, tools, skills, guardrails, memory, a workflow, and first-run assets.

<!-- include: examples/docs/gaps/gap-work/brief/smallest.ts#L5-L22 -->
```ts
export const BRIEF =
  "Create a research analyst agent that reads public company filings, cites every source it " +
  "uses, and needs approval before it sends anything outside the team.";

export async function main() {
  const plan = createAgentBuilderPlanFromBrief(BRIEF, { id: "filings_analyst", model: "echo" });
  console.log(`category: ${plan.category}, title: ${plan.title}`);
  console.log(`tools: ${plan.tools.join(", ")}`);
  console.log(`skills: ${(plan.agent.skills ?? plan.recommendedSkills).join(", ")}`);
  console.log(`guardrails: ${plan.guardrails.join(", ")}`);
  console.log(`memory scopes: ${plan.agent.memory?.scopes?.join(", ")}`);
  console.log(`workflow: ${plan.workflow.nodes.map((node) => node.id).join(" -> ")}`);
  console.log(`first-run stages: ${plan.firstRun.lifecycle?.map((stage) => stage.id).join(", ")}`);
  console.log(`eval cases: ${plan.firstRunEvalSuite.cases.length}, ` +
    `simulation turns: ${plan.firstRunSimulationScenario.turns.length}`);
  console.log(`templates: ${OMEGA_BUILDER_TEMPLATES.map((template) => template.id).join(", ")}`);
  return plan;
}
```

### Make the app and ask it something

`createOmegaAppFromBrief` builds the same plan and an `OmegaApp` around it, with scaffold tools for the plan's tool names. Without a `model` it runs on `echo`; set `OMEGA_LIVE_MODEL` and the example passes that model and its provider instead.

<!-- include: examples/docs/gaps/gap-work/brief/first-run.ts#L13-L20 -->
```ts
export async function main(live = process.env.OMEGA_LIVE_MODEL) {
  const created = createOmegaAppFromBrief(BRIEF, {
    id: "filings_analyst",
    bundle: false,
    ...(live !== undefined ? { model: live, providers: [createProviderFromModel(live)] } : {})
  });
  const answer = await created.app.run("What did the latest filing say about revenue?");
  console.log(`agent ${created.agent.spec.id} on ${created.agent.spec.model}: ${answer.content}`);
```

### Run the first-run suite and the rehearsal

The generated suite has no judges, so it checks only that every case runs: the wiring. A suite made with `expectedOutputContains` judges each answer. The rehearsal plays a careful operator over several turns.

<!-- include: examples/docs/gaps/gap-work/brief/first-run.ts#L22-L31 -->
```ts
  const wiring = await created.app.evaluate(created.evalSuite);
  const strictSuite = createAgentBuilderFirstRunEvalSuite(created.plan, {
    id: "filings_analyst-strict",
    expectedOutputContains: "Sources:"
  });
  const strict = await created.app.evaluate(strictSuite);
  const rehearsal = await created.app.simulate(created.simulationScenario);
  console.log(`wiring suite: ${wiring.passedCases}/${wiring.caseResults.length} passed`);
  console.log(`strict suite: ${strict.passedCases}/${strict.caseResults.length} passed`);
  console.log(`rehearsal: ${rehearsal.passedTurns}/${rehearsal.turnResults.length} turns passed`);
```

### Decide whether it is ready

`firstRunEvidencePacket` turns the results into receipts, and `createOmegaNoUiPrototypeReadiness` turns gates into one verdict: `ready`, `attention_required` (only optional gates are open) or `blocked` (a required gate failed or is missing).

<!-- include: examples/docs/gaps/gap-work/brief/first-run.ts#L33-L56 -->
```ts
  const receipt = (passed: boolean, id: string) =>
    ({ status: passed ? "passed" : "failed", evidenceRefs: [id] });
  const packet = firstRunEvidencePacket({
    evalResult: receipt(strict.passed, strict.id),
    simulationResult: receipt(rehearsal.passed, rehearsal.id)
  });
  const refs = packet.receipts;
  const readiness = createOmegaNoUiPrototypeReadiness({
    generatedAt: "2026-09-27T00:00:00.000Z",
    gates: [
      { id: "first-run-eval", required: true, status: strict.passed ? "passed" : "failed",
        summary: `${strict.passedCases}/${strict.caseResults.length} judged cases passed`,
        evidenceRefs: refs.evalResult.evidenceRefs },
      { id: "first-run-rehearsal", required: true, status: rehearsal.passed ? "passed" : "failed",
        summary: `${rehearsal.passedTurns} rehearsal turns passed`,
        evidenceRefs: refs.simulationResult.evidenceRefs },
      { id: "live-model", required: false, status: live !== undefined ? "passed" : "missing",
        summary: live !== undefined ? `ran on ${live}` : "not yet run on a real model",
        evidenceRefs: [] }
    ]
  });
  console.log(`readiness: ${readiness.status}`);
  for (const blocker of readiness.blockers) console.log(`  blocker: ${blocker}`);
  return { created, wiring, strict, rehearsal, packet, readiness };
```
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/gaps/gap-work/brief/brief.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/brief/first-run.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/brief/first-run.ts -->
```text
agent filings_analyst on echo: Echo: What did the latest filing say about revenue?
wiring suite: 8/8 passed
strict suite: 0/8 passed
rehearsal: 6/6 turns passed
readiness: blocked
  blocker: first-run-eval: 0/8 judged cases passed
```

That is the result for `echo`: the app is wired, every case and turn runs, and no answer names its sources, so the judged suite fails and the verdict is `blocked`. On a real model the judged cases decide it.

The plan from the first step. Its `tools` are the scaffold names the brief compiler makes up for you to implement, not names from the connector catalog below, so `read_url` here is not the catalog's `web_fetch`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/brief/smallest.ts -->
```text
category: research, title: Research Analyst Agent
tools: web_search, read_url, extract_pdf, quote_sources, approval_request
skills: source-triage, citation-review, approval-aware-execution
guardrails: no-secrets, cite-uncertainty, approval-for-external-actions
memory scopes: agent, workspace
workflow: input -> agent -> approval -> final
first-run stages: create, connect, prove, operate, learn, ship
eval cases: 8, simulation turns: 6
templates: support-operator, sandboxed-engineer, realtime-voice-operator, research-analyst, personal-operator
```

## Options

| Function | Option | Default | Effect |
| --- | --- | --- | --- |
| `createAgentBuilderPlanFromBrief`, `createOmegaAppFromBrief` | `id` | from the title | The agent id. |
| | `model` | `resolveDefaultBuilderModel(env)` (`OMEGA_MODEL`, then the first configured vendor key or `AGENTCC_API_KEY`, otherwise `echo`) for both the plan and `createOmegaAppFromBrief` | The agent's model id. |
| | `category` | none | Picks the category outright. The brief's keywords still choose the tools, skills and guardrails. |
| | `defaultCategory` | `enterprise` | The category when the brief has no category keyword and no governed keyword. |
| `createOmegaAppFromBrief` | `bundle` | a bundle | `false` skips the release bundle; an object sets its `id`, `name`, `version`, cases and profiles. |
| | `providers`, `tools`, `skills`, and any other `createOmega` option | none | Passed to the app. Your `tools` replace the scaffolds with the same names. |
| `createAgentBuilderFirstRunEvalSuite`, `createAgentBuilderFirstRunSimulationScenario` | `id`, `name`, `source` | generated | Names the suite or scenario. |
| | `expectedOutputContains` | none | Adds an `output.contains` judge to every case or turn. |
| `createOmegaNoUiPrototypeReadiness` | `gates` | required | Each `{ id, required, status, summary, evidenceRefs }`; `status` is `passed`, `warning`, `failed`, `missing` or `not_required`. |
| | `blockers`, `evidenceRefs`, `artifactRefs`, `next`, `generatedAt`, `readinessId` | none | Recorded on the packet, which is fingerprinted. |

The brief is read by keyword lists, not by a model. A keyword matches a whole word or its plural, and a verb keyword its `-ed` and `-ing` forms too: `cites` and `testing` match, but "locally" does not match `call`, nor "report" `repo`.

Words such as `cite` or `source` add the research signal and the `cite-uncertainty` guardrail; `approval`, `risk`, `audit` or `privacy` add the governed signal, an `approval_request` tool and the `approval-for-external-actions` guardrail. The test runs the same brief with "asks before sending" in place of "needs approval", and it gets no approval guardrail. Read the plan before you use it.

Each category counts its keywords, and the highest count picks the category. A keyword before the brief's first `that`, `which`, `who`, `with`, `using` or `to`, or before its first punctuation mark (`.`, `!`, `?`, `,`, `:` or `;`), counts three times. A tie goes to engineering, then realtime, personal, research and enterprise. `category` skips the count. On 220 briefs written and labelled for the core test, the count picks the labelled category for 186.

`createAgentSpecFromBuilderBrief(brief, options)` returns only the plan's `agent`; `createAgentBuilderPlanFromBrief` is the same call with everything else. `getAgentBuilderTemplate(id)` returns one of five ready-made templates (`support-operator`, `sandboxed-engineer`, `realtime-voice-operator`, `research-analyst`, `personal-operator`), and `createAgentSpecFromBuilderTemplate(id)` copies its spec, adapted to this host ([Templates and the host](#templates-and-the-host)).

To build from parts instead, the connector catalog declares 97 channels, tools, model routes, automations and integrations. Most of them do not ship in this release: each entry's `status` says which. `available` means every tool it names has an executor that `@omega/core`, `@omega/browser-tools-provider` or `@omega/computer-use-provider` exports; `partial` means some do, and `plannedTools` lists the rest; `planned` means nothing behind it ships, which is true of every channel and of most integrations. A channel id in the catalog is a declaration with no code bound to it; Slack, Telegram and WhatsApp channels that do ship come from `@omega/gateway`'s adapters, on [Gateway](../../integrations/channels/gateway.md). Filter the catalog with `listOmegaConnectors({ kind, status, source, tag, ids })`; `resolveOmegaConnectors(ids)` throws on an unknown id. Then `createPersonalAgentKit({ id, name, model, connectors, workspaceRoot })` turns a list into an agent spec, a workflow with an approval step, and the files for its workspace. The agent gets only the tools that ship; registering their executors is up to you, as on [Built-in toolkit](../../integrations/tools/built-in-toolkit.md). The planned tools are recorded in the spec's metadata and under a Planned heading in `TOOLS.md`. The kit writes no files and connects no accounts. Its sandbox has no network and depends on the host, as for the templates. With no `connectors` it uses `OMEGA_DEFAULT_PERSONAL_CONNECTOR_IDS`, which includes Desktop Control: its nine `computer_*` tools act on a desktop in Docker, and a `connectors` list without `tool.desktop-control` leaves them out. Where Docker or the computer-use provider is missing, the kit's `desktopControl` says which, and `kit.desktopControlTools` holds refusal tools to register; a host that registers the real tools passes `desktopControlHost: describeDesktopControlHost({ providerInstalled: () => true })`. See [Computer use](../../integrations/tools/computer-use.md). 17 of the 30 default connectors are `planned`: the kit records them and gives the agent none of their tools. Its `model` defaults to `resolveDefaultBuilderModel(env)` (`OMEGA_MODEL`, then the first configured vendor key or `AGENTCC_API_KEY`, otherwise `echo`), matching plans, templates, and `createOmegaAppFromBrief`; pass any `vendor:model` string to override. Connector tools and skills are exposed on `recommendedTools` and `recommendedSkills` so the unedited spec runs on stock `runAgent`, while the CLI promotes any built-ins it registers.

<!-- include: examples/docs/gaps/gap-work/brief/connectors.ts#L6-L40 -->
```ts
export async function main() {
  const kinds = [
    "channel", "tool", "model", "automation", "realtime", "workspace", "integration"
  ] as const;
  for (const kind of kinds) {
    const all = listOmegaConnectors({ kind });
    const count = (status: string) => all.filter((connector) => connector.status === status).length;
    console.log(`${kind}: ${all.length} connectors ` +
      `(${count("available")} available, ${count("partial")} partial, ${count("planned")} planned)`);
  }
  const picked = resolveOmegaConnectors(["channel.webchat", "tool.web-search", "tool.files"]);
  for (const connector of picked) {
    console.log(`picked ${connector.id}: ${connector.status}, risk ${connector.risk}, ` +
      `auth ${connector.auth.join("/")}`);
  }
  try {
    resolveOmegaConnectors(["tool.teleport"]);
  } catch (error) {
    console.log((error as Error).message);
  }

  const kit = createPersonalAgentKit({
    id: "desk_helper",
    model: "echo",
    connectors: picked.map((connector) => connector.id)
  });
  console.log(`agent tools: ${(kit.agent.tools ?? kit.recommendedTools).join(", ")}`);
  const planned = kit.connectors.flatMap((connector) => connector.plannedTools ?? []);
  console.log(`planned, not given to the agent: ${planned.join(", ")}`);
  console.log(`sandbox network: ${kit.agent.sandbox?.network}`);
  console.log(`workflow: ${kit.workflow.nodes.map((node) => node.kind).join(" -> ")}`);
  const files = kit.bootstrapFiles.filter((file) => file.required).map((file) => file.path);
  console.log(`workspace files: ${files.join(", ")}`);
  return kit;
}
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/brief/connectors.ts -->
```text
channel: 31 connectors (0 available, 0 partial, 31 planned)
tool: 24 connectors (6 available, 5 partial, 13 planned)
model: 16 connectors (16 available, 0 partial, 0 planned)
automation: 8 connectors (0 available, 2 partial, 6 planned)
realtime: 2 connectors (0 available, 2 partial, 0 planned)
workspace: 1 connectors (0 available, 1 partial, 0 planned)
integration: 15 connectors (1 available, 0 partial, 14 planned)
picked channel.webchat: planned, risk medium, auth none
picked tool.web-search: available, risk medium, auth api_key/none
picked tool.files: partial, risk high, auth local_profile
Unknown Omega connector: tool.teleport
agent tools: web_search, file_list, file_read, file_write, file_delete, file_move
planned, not given to the agent: gateway_receive, message_send, file_search, apply_patch
sandbox network: none
workflow: input -> agent -> approval -> output
workspace files: AGENTS.md, SOUL.md, USER.md, IDENTITY.md, TOOLS.md, HEARTBEAT.md, BOOT.md, BOOTSTRAP.md, MEMORY.md, SKILLPACKS.md, INTEGRATIONS.md
```

`omega prototype readiness` is a different, fixed packet: it composes Omega's own code-worker and benchmark evidence from `.omega/`, not your agent's. For your agent, call `createOmegaNoUiPrototypeReadiness` with your own gates, as above.

<details><summary>Source</summary>

The brief compiler (`packages/core/src/builder.ts:572-646`), its keywords and category rule (`packages/core/src/builder-brief-signals.ts:48-58`, `:93-145`), whole-word matching (`:180-201`) and the labelled briefs (`packages/core/test/fixtures/builder-brief-categories.json`, scored by `packages/core/src/builder-brief-signals.test.ts`); its guardrails (`packages/core/src/builder.ts:2456-2479`); the first-run assets (`:606-663`); the templates (`:284-505`); the app (`packages/core/src/framework.ts:3009-3111`) and your tools first (`packages/core/src/framework.ts:5572-5585`); the evidence packet (`packages/core/src/framework.ts:3113-3135`); the readiness verdict (`packages/core/src/prototype-readiness.ts:166-228`); the connectors and the kit (`packages/core/src/connectors.ts:1179-1227`, `:228-264`), the default connectors, with Desktop Control (`:1119-1157`), the status of each entry (`:56-66`, `:1436-1442`) and the kit's default model (`:1277`); the CLI packet (`packages/cli/src/cli-main.ts:1018`).

</details>

### Templates and the host

`createAgentSpecFromBuilderTemplate("personal-operator")` and `createPersonalAgentKit()` ask for a sandbox with no network. A local sandbox cannot hold that on some hosts, such as Ubuntu 24.04 by default and Windows, and there it refuses every shell command. So both make the check `omega init` makes ([Sandbox options](../../components/sandbox-options.md#image-and-network)):

- **A local sandbox holds no network here:** the local sandbox, as declared.
- **It cannot, and Docker can:** a docker sandbox with `network: "none"` and image `node:22-bookworm`. It keeps the root, mounted at `/workspace`, and the timeout, environment and command lists. Pull the image before the first command (`docker pull node:22-bookworm`).
- **Neither:** the local sandbox. Each command is refused before it runs, and the message ends with a one-line `Fix:`.

The network stays off. A Docker daemon with user-namespace remapping (`userns-remap`) cannot hold it: its container's user is another host user, which cannot write the owner-only root. A rootless daemon is not used either, as a precaution: no measurement so far shows that its user mapping lets the container write that root. Both functions take the host's answer, `describeSandboxNetworkNoneHost()`, as `networkNoneHost`. Unset, they ask this host: on Linux the namespace probe and, where it fails, `docker version` and `docker info`, once per process and 5 seconds at most each; on macOS one file check. `createPersonalAgentKit` with Desktop Control among its connectors, as by default, also asks Docker for its `desktopControl` status, unless `desktopControlHost` gives the answer or `networkNoneHost` carries one. `getAgentBuilderTemplate(id)` and `OMEGA_BUILDER_TEMPLATES` give the templates as declared.

The first-run proof makes the same check. For a local sandbox with no network that this host refuses, the `sandbox-posture` item of `createAgentBuilderFirstRunProof(agent, workflow, { networkNoneHost })`, and of the plan's `firstRun`, is `blocked`, not `ready`. Its `detail` says `network "none" refused on this host (<why>)`, its `evidence` is the reason and its `next` is `Fix: <fix>.`. `omega init` writes that item to `.omega/first-run.json` and does not count it as ready ([Project structure](../../get-started/project-structure.md#sandbox-modes)), and `omega first-run status` reports it `blocked` too ([The launch checklist](../../get-started/project-structure-reference.md#the-launch-checklist)). Tests check each case on simulated hosts, with and without Docker, and on a daemon that remaps user namespaces.

<details><summary>Source</summary>

The template's adaptation (`packages/core/src/builder.ts:557-566`, `packages/core/src/builder.ts:183-186`) and the kit's sandbox (`packages/core/src/connectors.ts:1229-1233`, `packages/core/src/connectors.ts:1310`); the first-run posture (`packages/core/src/builder.ts:2571-2576`, `packages/core/src/builder.ts:2601-2616`); the host check and the docker policy (`packages/core/src/sandbox-network-host.ts:234-304`), and Docker's probe with `docker info` (`packages/core/src/sandbox-network-host.ts:155-209`).

</details>

## If something goes wrong

- A case with no judges passes whenever the run completes: add `expectedOutputContains`, or your own judges, before you trust a pass.
- The generated tools are scaffolds that return placeholders. Replace each with a real tool, by passing `tools` with the same names, before any release.
- Of the plan's `guardrails`, `no-secrets` names the built-in `secrets` check and is enforced. The others carry no check, have severity `warn` and enforce nothing: each run reports them `unenforced`. Attach a check to each id with `guardrailChecks`; see [Security: guardrails](../../production/security-guardrails.md#guardrails) and [Known issues](../../help/known-issues.md#guardrails-without-a-check-are-not-enforced).

## Related

<!-- cards -->
- [Define agents in Markdown](define-agents-in-markdown.md): keep the agent as a file once the plan is right.
- [Evals](../../production/evals.md): judges, suites and the proof gate.
- [Run a personal agent](run-a-personal-agent.md): the personal agent a connector kit describes.
<!-- /cards -->
