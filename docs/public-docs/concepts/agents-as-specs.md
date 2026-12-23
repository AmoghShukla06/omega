# Agents as specs
<!-- page: type=concept status=ready -->

An agent in Omega is data: a JSON spec that names its model, its instructions and its tools, which you can validate, keep in version control, and run from code or from the command line. The code behind the tools stays in your program, and whatever runs the spec supplies it.

```mermaid title="From spec to run"
flowchart TD
  code[agent in code] --> spec[(The spec: plain JSON)]
  file[omega init, or<br/>omega.agent.json by hand] --> spec
  spec --> schema{Schema check:<br/>are the fields<br/>well formed?}
  schema -->|no| fix[Fix the fields it names]
  schema -->|yes| contract{Contract: are its<br/>model, tools and<br/>skills registered?}
  contract -->|no| stop[The run stops before<br/>any model call]
  contract -->|yes| run(The agent loop runs)
  spec -.-> blueprint[Blueprint: from-spec,<br/>validate, compile]
  class stop warn
  class run ok
```

## When to use

- **The agent should be reviewed in a pull request and checked in CI:** keep it as a JSON spec. See [How it works](#how-it-works).
- **The same agent runs from your code and from the command line:** see [Running a spec](#running-a-spec) and the [CLI spec agent](../../../examples/cookbook/03-cli-spec-agent/README.md) recipe.
- **You want to ship an agent to another team:** see [Blueprints and bundles](#blueprints-and-bundles) and the tutorial [Share your agent](../tutorials/share-your-agent.md).
- **You prefer to write agents in files:** see [Define an agent in files](../how-to/agents/define-an-agent-in-files.md).

## When not to use

- **A one-off script:** write [`agent({...})`](../components/agents.md) in code; it builds the spec for you.
- **The behaviour lives in code that cannot be data:** a tool's `execute` stays a function in your program, and the spec only names it. See [Tools](../components/tools.md).

## Why it exists

An agent written only as code is hard to review and hard to move: its model, its tools and its limits are spread across function calls. A spec puts them in one file. The file can be reviewed in a pull request, checked in CI, diffed between releases, and run by the CLI with no build step.

Some of an agent cannot be data. A tool's `execute` is a function, and a function does not serialize. So the spec names each tool, and the program that runs the spec registers the tool under that name. The split is deliberate: the spec says what the agent may do, and your code says how.

## How it works

**What a spec holds.** Four fields are required: `id`, `name`, `instructions` and `model`. The optional fields say what the agent may use and how it behaves: `tools`, `skills` and `handoffs` by name, and the `memory`, `learning` and `sandbox` policies. [The agent spec schema](../reference/agent-spec-schema.md) lists every field.

**From code to spec.** The function `agent({...})` returns `{ spec, tools }`: the spec is the JSON, and `tools` holds the definitions the spec names. It derives `id` from `name` when you omit it, uses `echo` as the model when you name none, and sets `sandbox: { mode: "none" }` when you set no sandbox.

In the example, an agent built in code is written out as JSON, read back, and run:

<!-- include: examples/docs/concepts/a/agent-spec.ts#L4-L42 -->
```ts
import {
  agent,
  createOmega,
  createProviderFromModel,
  parseAgentSpec,
  tool,
  validateAgentSpec
} from "@omega/core";

export const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main() {
  const helper = agent({
    name: "Weather helper",
    instructions: "Call get_weather, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [getWeather]
  });
  const file = JSON.stringify(helper.spec, null, 2); // (1)
  console.log(file);

  const broken = validateAgentSpec({ ...helper.spec, model: "" }); // (2)
  for (const issue of broken.issues) console.log(`invalid: ${issue.path} ${issue.message}`);

  const loaded = parseAgentSpec(JSON.parse(file)); // (3)
  const app = createOmega({
    providers: [createProviderFromModel(loaded.model)],
    tools: [getWeather], // (4)
    agents: [loaded]
  });
  const result = await app.run("What's the weather in Lisbon today?");
  console.log(`answer: ${result.content}`);
  return { spec: helper.spec, loaded, result };
}
```

<!-- annotations -->
1. The agent as data. This is what `omega.agent.json` holds.
2. Schema validation returns every issue with its path; it does not throw.
3. `parseAgentSpec` validates and returns the spec, or throws `Invalid AgentSpec:` with the same issues.
4. The spec names `get_weather`; the app supplies the tool itself.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/agent-spec-output.ts -->
```text
{
  "id": "weather-helper",
  "name": "Weather helper",
  "instructions": "Call get_weather, then answer in one sentence.",
  "model": "openai:gpt-4o-mini",
  "tools": [
    "get_weather"
  ],
  "sandbox": {
    "mode": "none"
  }
}
invalid: $.model must be a non-empty string.
answer: In Lisbon today it is sunny and 24 degrees.
```

**Two checks, at two times.** A spec is checked when it is read, and again when it runs:

| Check | Asks | Run by | When it fails |
| --- | --- | --- | --- |
| Schema | Are `id`, `name`, `instructions` and `model` non-empty strings, and are `tools`, `memory`, `sandbox` and the other fields it checks well formed? | `validateAgentSpec`, `parseAgentSpec`, `omega validate --spec` | You get each issue with its JSON path, such as `$.model` |
| Contract | Is the model's provider registered, and every tool, skill and handoff target? | `createAgentContract`; the runtime before every run; `omega contract --spec` | The run throws `Agent contract blocked` before any model call |

A contract's status is `ready`, `degraded` (it resolved, with warnings such as running without a sandbox) or `blocked`. Its fingerprint covers what the agent can use, such as the model, the tools and the sandbox, but not the instructions. The `omega contract` command saves a contract with `--version-out` and compares two with `--diff-from`, so a review can see when an agent gained a tool.

A contract policy (`--policy development|release|enterprise`, or `contractPolicy` in code) adds rules a run must also meet:

- `development` adds none: a `degraded` contract runs.
- `release` requires every dependency to resolve, a `local` or `docker` sandbox, and approval and evidence for high-risk tools.
- `enterprise` allows only a `docker` sandbox with a command allowlist, applies the approval and evidence rules from medium risk, and refuses any warning.

<details><summary>Source</summary>

The required and optional fields: `packages/core/src/types.ts:1093-1242`. `agent()` builds the spec, the id and the defaults (`packages/core/src/framework.ts:3279-3330`); its model defaults to `echo` (`packages/core/src/framework.ts:317-323`). Schema validation checks the listed fields and ignores unknown ones (`packages/core/src/schema.ts:1379-1423`); `parseAgentSpec` throws `Invalid AgentSpec:` (`packages/core/src/schema.ts:1493-1510`). The contract resolves model, tools, skills and handoffs and hashes the result without the instructions (`packages/core/src/agent-contract.ts:408-476`); its status (`packages/core/src/agent-contract.ts:1201-1209`); the runtime blocks on it before the first model call (`packages/core/src/runtime.ts:3127-3145`). The built-in policies: `packages/core/src/agent-contract.ts:262-305`, and how a policy judges a contract: `packages/core/src/agent-contract.ts:496-502`, `packages/core/src/agent-contract.ts:546-555`. The `omega contract` flags: `packages/cli/src/cli-main.ts:9686`.

</details>

## Running a spec

From code, pass the spec to `createOmega` or `runAgent`, with the tools and providers it names: both accept an `agent()` result or a spec loaded from a file. From a terminal, `omega run --spec omega.agent.json --input "…"` runs it too. Without `--backend`, the CLI registers only the keyless `echo` provider, so the spec's `model` must be `echo`. With `--backend`, the CLI resolves a real provider and runs the spec on it in place of the spec's `model`.

The CLI runs in its own process with its own built-in tools, so it cannot call tool code that lives only in your program. A tool you declare in `omega.capabilities.json` beside the spec runs as a stub whose every result says it is one: enough to rehearse the spec, and refused by the `release` and `enterprise` policies.

<details><summary>Source</summary>

`runAgent` accepts an `agent()` result or plain options, and `createOmega` also accepts a spec (`packages/core/src/framework.ts:2949-2954`, `packages/core/src/framework.ts:5583-5599`); the test beside the example runs a loaded spec both ways. `omega run --spec` registers `echo` and resolves another provider only with `--backend` (`packages/cli/src/cli-main.ts:1496-1515`). The CLI builds its runtime with its own tool registry, plus what `omega.capabilities.json` declares (`packages/cli/src/contract-registries.ts:26-60`, `packages/cli/src/contract-registries.ts:143-156`), plus `load_skill` when the working directory holds an applied learned skill or runbook, or an active signed skill that verifies, except as [Learned skills in later sessions](../production/self-improvement-learning.md#learned-skills-in-later-sessions) lists (`packages/cli/src/cli-main.ts:1500`). `omega validate` warns about tools the CLI cannot supply (`packages/cli/src/cli-main.ts:1734-1786`). A tool declared in `omega.capabilities.json` registers as a marked stub (`packages/core/src/project-capabilities.ts:130-151`), which a policy with `requireResolvedTools` refuses (`packages/core/src/agent-contract.ts:512-520`).

</details>

## Blueprints and bundles

A blueprint is a spec drawn as a graph: one node for the agent, the model, each tool, skill and handoff, the memory, learning and sandbox policies, the release gates (eval, simulation and optimization), and deployment. The `omega blueprint` commands move between the two forms:

| Command | What it does |
| --- | --- |
| `omega blueprint from-spec --spec omega.agent.json --out omega.blueprint.json` | Writes the blueprint of a spec |
| `omega blueprint validate omega.blueprint.json` | Compiles it and reports each issue; exits 1 on an error |
| `omega blueprint compile omega.blueprint.json --out omega.agent.json` | Writes the spec the blueprint compiles to |

Compiling also resolves the contract and lists the release gates, each with the command that runs it. To ship agents together with their workflows, eval suites and release commands, package them as a framework bundle ([Framework bundles](../deploy/framework-bundles.md)).

A governed process can also become a spec. The handle that `harness.defineAgentProcess(...)` returns has a `graduate(...)` method. It maps the process to a managed agent spec, a separate format from `AgentSpec`: its identity, its admitted tool and skill grants, its budget and its approval policy. The process's `main` is a function, so it stays code. See [Governed processes](../orchestration/governed-processes.md).

<details><summary>Source</summary>

The blueprint's node kinds: `packages/core/src/builder.ts:26-41`; a spec becomes nodes at `packages/core/src/builder.ts:1433-1661`; compiling returns the spec, the contract and the release gates (`packages/core/src/builder.ts:114-121`, `packages/core/src/builder.ts:1340`). The commands: `packages/cli/src/blueprint-command.ts:13-113`. Graduation: `packages/core/src/harness-os/sdk/define-agent-process.ts:151`, `packages/core/src/harness-os/sdk/graduate.ts:62-112`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A spec's `guardrails` carry no check, since a check is a function: they are drawn in the blueprint but enforce nothing unless you attach a check by id with `guardrailChecks`. [Details](../help/known-issues.md#guardrails-without-a-check-are-not-enforced)
> - Schema validation reports an unknown field only as a warning (`omega validate` prints `Warning: $.<field> is not an AgentSpec field and is ignored at run time.`), so a misspelled optional field still passes and is ignored.
> - `from-spec` then `compile` fills in the blueprint's defaults. A spec with no memory or learning policy comes back with memory on (recalling from `agent` and `workspace`, writing both sides of the conversation) and learning in `candidate` mode. Diff the compiled spec before you use it.

<details><summary>Source</summary>

Declared guardrails run through checks attached by id or through a built-in declaration, on the stages those checks cover (`packages/core/src/guardrails.ts:244-250`). With `strictGuardrails` enabled by default, an unchecked `block` guardrail refuses the run; other unchecked rules are reported as `unenforced` (`packages/core/src/runtime.ts:11976-11985`, `packages/core/src/guardrails.ts:589-603`). The blueprint supplies its memory and learning defaults when those policies are absent (`packages/core/src/builder.ts:1997-2023`). The test beside the example checks the misspelled field and the blueprint round trip (`examples/docs/concepts/a/agent-spec.test.ts:80-99`, `examples/docs/concepts/a/agent-spec.test.ts:111-119`).

</details>

## Where you meet it

- [Agents](../components/agents.md): every option of `agent()` and of a run.
- [The agent spec schema](../reference/agent-spec-schema.md): every field, with a complete example.
- [Project structure](../get-started/project-structure.md): the files `omega init` writes, and what `omega run` reads.
- [Define an agent in files](../how-to/agents/define-an-agent-in-files.md).
- [Cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md): an agent as a spec, run from the CLI.

## Terms

- [Agent spec](../reference/glossary.md#agent-spec) and [agent](../reference/glossary.md#agent)
- [Agent process](../reference/glossary.md#agent-process)
- [Release gate](../reference/glossary.md#release-gate)

## Next steps

<!-- cards cols=3 -->
- [Agents](../components/agents.md): define and run an agent, option by option.
- [The agent loop](agent-loop.md): what happens once the contract is ready.
- [Project structure](../get-started/project-structure.md): an agent as a directory of files.
<!-- /cards -->
