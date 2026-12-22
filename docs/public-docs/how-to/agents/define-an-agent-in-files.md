# Define an agent in files
<!-- page: type=how-to status=ready backed-by=examples/cookbook/03-cli-spec-agent evidence=ci applies-to=cli,sdk -->

Keep an agent as a JSON spec file with an eval suite beside it, and check both from the command line.

## When to use

- **Your team reviews agents like config,** in pull requests ([steps](#steps)).
- **CI must gate an agent** on an eval suite before release ([Add an eval suite and run it](#add-an-eval-suite-and-run-it)).
- **People without TypeScript run the agent** from the command line ([Cookbook 03](../../../../examples/cookbook/03-cli-spec-agent/README.md)).

<details><summary>Source</summary>

The live test runs the `--backend vertex` command below with a real key: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/agents/ha/define-an-agent-in-files.live.test.ts`. CI does not run it. Gemini answered with two bullets, one for the CSV export and one for the login timeouts.

</details>

## When not to use

- **The agent needs code-defined tools or logic.** Define it in TypeScript ([Agents](../../components/agents.md)).
- **You prefer instructions as prose.** Write a Markdown definition ([Define agents in Markdown](define-agents-in-markdown.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)). No API key: the spec runs on the built-in `echo` model.
- Run the commands from the repository root. `node packages/cli/dist/index.js` is the checkout's `omega` command.
- Read [Keep an agent in a file](../../components/agents.md#keep-an-agent-in-a-file) for how a spec relates to code.

## Steps

<!-- steps -->
### Write the spec

A spec needs `id`, `name`, `instructions` and `model`. `echo` repeats the input, so the spec runs with no key. The `sandbox` block is there for the release policy that the check below applies. [Agent spec fields](../../components/agents-options.md#agentspec) lists every field.

<!-- include: examples/cookbook/03-cli-spec-agent/agent/omega.agent.json -->
```json
{
  "id": "release-notes",
  "name": "Release notes writer",
  "instructions": "Turn the list of merged changes you are given into short release notes: one bullet per change, in user-facing words, with no internal ticket numbers.",
  "model": "echo",
  "tools": [],
  "sandbox": {
    "mode": "local",
    "root": ".omega/workspace",
    "network": "none",
    "inheritEnv": false
  }
}
```

### Validate it

<!-- verified-by: examples/cookbook/03-cli-spec-agent/index.test.mjs -->
```bash
node packages/cli/dist/index.js validate --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json
```

<!-- output-of: node packages/cli/dist/index.js validate --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json -->
```text
AgentSpec valid: examples/cookbook/03-cli-spec-agent/agent/omega.agent.json
```

An invalid spec prints `AgentSpec invalid:` and one line per bad field, such as `- $.instructions: must be a non-empty string.`, and exits 1. Tools and skills the CLI cannot resolve get a warning on standard error, with exit code 0.

### Run it

<!-- verified-by: examples/cookbook/03-cli-spec-agent/index.test.mjs -->
```bash
node packages/cli/dist/index.js run --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json --input "Merged: add CSV export; fix login timeout"
```

<!-- output-of: node packages/cli/dist/index.js run --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json --input "Merged: add CSV export; fix login timeout" -->
```text
Echo: Merged: add CSV export; fix login timeout
```

Without `--backend`, `omega run` registers only `echo`, so a spec whose `model` names a vendor is blocked and exits 1. With `--backend`, that backend's provider replaces the spec's `model` for the run.

### Add an eval suite and run it

The suite's `judges` run on every case, and each case adds its own. `trace.max_turns` counts model calls, and `output.contains` with `all` needs every fragment in the answer.

<!-- include: examples/cookbook/03-cli-spec-agent/agent/omega.eval.json -->
```json
{
  "id": "release-notes-gate",
  "name": "Release notes CI gate",
  "judges": [
    { "kind": "trace.excludes", "params": { "kinds": ["run.failed"] } },
    { "kind": "trace.max_turns", "params": { "max": 1 } }
  ],
  "cases": [
    {
      "id": "keeps-every-change",
      "input": "Merged: add CSV export; fix login timeout",
      "judges": [{ "kind": "output.contains", "params": { "all": ["CSV export", "login timeout"] } }]
    },
    {
      "id": "keeps-a-single-change",
      "input": "Merged: bump dependencies",
      "judges": [{ "kind": "output.contains", "params": { "text": "bump dependencies" } }]
    }
  ]
}
```

<!-- verified-by: examples/cookbook/03-cli-spec-agent/index.test.mjs -->
```bash
node packages/cli/dist/index.js eval --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json --suite examples/cookbook/03-cli-spec-agent/agent/omega.eval.json
```

```text title="Recorded run (the trace ids differ every run)"
Eval suite: release-notes-gate
Provider: echo
Spec: examples/cookbook/03-cli-spec-agent/agent/omega.agent.json
Suite: examples/cookbook/03-cli-spec-agent/agent/omega.eval.json
Result: passed (2/2 cases, score 1.000)

- keeps-every-change: passed score=1.000 trace=trace_057972ac-d9d5-4e9a-ab20-a4489ecdd6df
- keeps-a-single-change: passed score=1.000 trace=trace_d8a01f00-7a00-446f-9826-b71df2a2cb68
```

`eval` exits 1 when any case fails. The trace ids differ on every run.
<!-- /steps -->

<details><summary>Source</summary>

`omega validate` prints the schema verdict on standard output and unresolved tools and skills on standard error, and exits 1 for an invalid spec (`packages/cli/src/cli-main.ts:1730-1766`). `omega run` registers `echo` and, with `--backend`, sets the run's model to the backend provider's id (`packages/cli/src/cli-main.ts:1501-1516`). `omega eval` exits 1 unless the suite passed (`packages/cli/src/cli-main.ts:6188`, `packages/cli/src/eval-ci-gate.ts:46`). The four fields a spec must have (`packages/core/src/schema.ts:1389-1392`). A case runs the suite's judges and then its own (`packages/core/src/evals.ts:410`); `trace.max_turns` counts `model.requested` events (`packages/core/src/evals.ts:1206-1214`); `output.contains` scores the share of fragments found, against a pass threshold of 1 by default (`packages/core/src/evals.ts:1096-1100`, `packages/core/src/evals.ts:452-453`).

</details>

## Check that it works

Cookbook 03 runs the four commands a CI job would, `validate`, `run`, `eval` and `contract --policy release`, in a copy of the spec's folder. It exits 0 only when each command exits as expected:

<!-- verified-by: examples/cookbook/03-cli-spec-agent/index.test.mjs -->
```bash
node examples/cookbook/03-cli-spec-agent/index.mjs
```

<!-- output-of: node examples/cookbook/03-cli-spec-agent/index.mjs -->
```text
gate: agent/omega.agent.json on echo
  PASS  validate  exit 0 (want 0)  AgentSpec valid: omega.agent.json
  PASS  run       exit 0 (want 0)  Echo: Merged: add CSV export; fix login timeout
  PASS  eval      exit 0 (want 0)  Result: passed (2/2 cases, score 1.000)
  PASS  contract  exit 0 (want 0)  Omega contract policy: warned

omega init support-desk: exit 0, 28 files
gate: the scaffold's own spec and suite on echo
  PASS  validate  exit 0 (want 0)  AgentSpec valid: omega.agent.json
  PASS  run       exit 0 (want 0)  Echo: Where is my order?
  PASS  eval      exit 0 (want 0)  Result: passed (6/6 cases, score 1.000)
  PASS  contract  exit 1 (want 1)  - ERROR policy.tool_preview_stub $.tools[0]: Tool 'search_docs' is a preview stub and must be replaced by a real registered tool before this policy passes.

gate passed: every command exited with the expected code
```

The first gate is this page's spec. `contract` passes it under the release policy with a `tools.empty` warning, and exits 1 for a spec the policy refuses, such as one with no `sandbox`. The second gate is a project from `omega init`, which the release policy refuses because its tools are stubs.

<details><summary>Source</summary>

`omega contract` exits 1 when the agent is not runnable under the policy (`packages/cli/src/cli-main.ts:2015`). The release policy allows only `local` and `docker` sandboxes (`packages/core/src/agent-contract.ts:283`).

</details>

## Variations

<!-- tabs -->
<!-- tab: Load the file in code -->
The same file loads in code with `parseAgentSpec`, from the directory that holds it:

<!-- include: examples/docs/how-to/agents/ha/define-an-agent-in-files.ts#L3-L12 -->
```ts
import { readFile } from "node:fs/promises";
import { createOmega, parseAgentSpec } from "@omega/core";

export async function main(specFile = "omega.agent.json") {
  const spec = parseAgentSpec(JSON.parse(await readFile(specFile, "utf8"))); // (1)
  const app = createOmega({ agents: [spec] }); // (2)
  const result = await app.run("Merged: add CSV export; fix login timeout");
  console.log(result.content);
  return result;
}
```

<!-- annotations -->
1. Throws `Invalid AgentSpec` with one line per bad field, the same check as `omega validate`.
2. `createOmega` registers `echo` itself. For a vendor model, add its provider under `providers`.

On cookbook 03's spec it prints the same `Echo:` answer as `omega run`.
<!-- tab: On a real model -->
> [!CAUTION]
> This calls Vertex AI with your service-account key, and bills your Google Cloud project.

<!-- verified-by: examples/docs/how-to/agents/ha/define-an-agent-in-files.live.test.ts -->
```text title="Run by the live test, not by CI: calls Vertex AI"
export GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json
node packages/cli/dist/index.js run --spec examples/cookbook/03-cli-spec-agent/agent/omega.agent.json --backend vertex --input "Merged: add CSV export; fix login timeout"
```

The project comes from `GOOGLE_CLOUD_PROJECT`, or else from the key file, and the location is `global` unless the model names a region, as in `vertex:gemini-3.5-flash@us-central1`. With `GOOGLE_CLOUD_LOCATION` set to a region, write the spec with that `@region` or unset the variable.
<!-- /tabs -->

<details><summary>Source</summary>

`--backend vertex` reads the key file named by the first non-blank value of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS`, the project and the location (`packages/core/src/vertex-credentials.ts:3-18`, `packages/cli/src/chat/vertex-backend.ts:92-116`). `parseAgentSpec` runs the same schema check as `omega validate`, and throws when it fails (`packages/core/src/schema.ts:1507-1509`, `packages/core/src/schema.ts:1494-1496`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `omega validate` accepts fields it does not know: a misspelt field prints a `Warning:` line, the spec still passes, and the field is ignored at run time.
> - `omega eval` uses `--provider`, not `--backend`, and defaults to `echo`. Match the spec's `model` to the provider id (`omega-gateway` for `chat-completions`, `omega-anthropic` for `anthropic`, or the id set by `--provider-id`).
> - A case with no judges at either level scores 1 when its run completes and passes the default threshold. For each suite or case object without its own `judges` key, `omega eval` refuses `judge` in any letter case, differently cased `judges`, and keys one case-sensitive edit from `judges` before any case runs. Unrelated fields such as `expectContains` are ignored and check nothing. See [judge-key validation](../../production/evals.md#how-it-behaves-under-failure).

<details><summary>Source</summary>

Provider selection and id defaults (`packages/cli/src/cli-main.ts:7776-7834`); `omega eval` registers only the selected provider (`packages/cli/src/cli-main.ts:6205-6206`). A case with no judges at either level scores 1 when its run completes and passes the default threshold (`packages/core/src/evals.ts:410`, `packages/core/src/evals.ts:451-453`, `packages/core/src/evals.ts:1470-1473`). The suite and case judge-key checks run before any case (`packages/core/src/evals.ts:345-346`, `packages/core/src/evals.ts:905`, `packages/core/src/evals.ts:935`, `packages/core/src/eval-suite-keys.ts:4-49`).

</details>

## If something goes wrong

- [Evals and releases](../../help/troubleshooting/evals-and-releases.md): a failing case, a suite that does not parse, a refused contract.
- [Running agents](../../help/troubleshooting/running-agents.md): a spec that `omega run` blocks.

## Related

<!-- cards -->
- [Cookbook 03](../../../../examples/cookbook/03-cli-spec-agent/README.md): the whole gate, with `omega init` and the release policy.
- [Agent options](../../components/agents-options.md#agentspec): every field of a spec.
- [CLI reference](../../reference/cli.md#omega-validate): `omega validate`, `run`, `eval` and `contract`.
- [Write an eval suite](../production/write-an-eval-suite.md): judges and cases in depth.
<!-- /cards -->
