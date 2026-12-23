# 10 · Prompt-versioned agent: diff, pin and roll back instructions
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/10-prompt-versioned-agent/index.test.mjs -->

Demonstrates: [Prompts](../../../docs/public-docs/components/prompts.md) · [Version prompts](../../../docs/public-docs/how-to/models/version-prompts.md) · [Agents as specs](../../../docs/public-docs/concepts/agents-as-specs.md) · [`omega prompt`](../../../docs/public-docs/components/prompts.md#the-omega-prompt-cli)

You build a support-triage agent whose instructions live in a prompt registry file instead of in code. The recipe captures the instructions the agent ships with as version 1, publishes an edited version 2 and diffs the two.

It runs the agent on the latest version, then rolls back to version 1 by id.

The user message comes from a second prompt with `{{variables}}`. The whole history is one JSON file in the format `omega prompt` reads and writes, so a version you publish from the CLI is the one the agent runs next.

## When to use

- **Instructions change often, and you must know which version answered.** See [2. Capture what is running as version 1](#2-capture-what-is-running-as-version-1).
- **A bad prompt change must roll back by id.** See [4. Run on a chosen version](#4-run-on-a-chosen-version).
- **Prompts take variables.** See [3. A message template with variables](#3-a-message-template-with-variables).

## When not to use

- **The instructions never change.** Keep them in the agent: [01 · Your first agent](../01-first-agent/README.md).
- **You want to know whether a new version is better, not only what changed.** Run an A/B gate: [56 · Workflow A/B gate](../56-workflow-ab-gate/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root ([Installation](../../../docs/public-docs/get-started/installation.md)). Run every command from the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/10-prompt-versioned-agent/index.test.mjs -->
```bash
node examples/cookbook/10-prompt-versioned-agent/index.mjs
```

<!-- output-of: node examples/cookbook/10-prompt-versioned-agent/index.mjs -->
```text
published support-triage v1 promptv_eac7f5920498d5a2 and v2 promptv_c8cb0752d7dcc723
diff v1 -> v2: changed $.template
latest (v2): billing
rolled back (v1): Billing should take this one: the customer was charged twice.
```

Version 2 asks for exactly one word and version 1 for a sentence, and the scripted model follows whichever instructions it is shown. Version ids are hashes of the content, so a keyless run always prints these ids. The store goes in a temporary directory unless you pass `--store <file>`.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/10-prompt-versioned-agent/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/10-prompt-versioned-agent/index.mjs
```

The run makes two model calls, one per version, and the recipe refuses a third. Version 1 records the live provider's id as its model, so the version ids differ from the keyless ones.
<!-- /tabs -->

## How it works

### 1. The agent as it ships

<!-- include: examples/cookbook/10-prompt-versioned-agent/index.mjs#L15-L49 -->
```js
import { join } from "node:path";
import {
  FilePromptRegistry,
  agent,
  applyPromptVersionToAgentSpec,
  createPromptVersionFromAgentSpec,
  diffPromptVersions,
  renderPromptVersion,
  runAgent
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const PROMPT_ID = "support-triage";
export const MESSAGE_PROMPT_ID = "ticket-message";

// 1. The model and the agent as it ships today. The scripted model follows the instructions it is
//    shown: one word when told to, a sentence otherwise. A live model reads the same instructions.
const triageReply = (request) => {
  const system = request.messages.find((message) => message.role === "system").content;
  return /exactly one word/.test(system) ? "billing" : "Billing should take this one: the customer was charged twice.";
};

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-triage", turns: [triageReply, triageReply] }, maxCalls: 2 });
}

export function triageAgent(model) {
  return agent({
    id: "support-triage",
    name: "Support triage",
    instructions: "You triage support tickets. Say which team should handle the ticket and why, in one sentence.",
    model: model.id
  });
}
```

The scripted model reads the system message it is sent. When the instructions say "exactly one word", it answers `billing`; otherwise it answers with a sentence. That makes the version the model saw visible in the output.

### 2. Capture what is running as version 1

<!-- include: examples/cookbook/10-prompt-versioned-agent/index.mjs#L51-L61 -->
```js
// 2. Publish versions. Version 1 is captured from the agent's spec, so the history starts with what
//    is running. Version 2 reuses that input and changes only the template, so the diff is one line.
export async function publishInstructions(registry, spec) {
  const captured = createPromptVersionFromAgentSpec(spec, { promptId: PROMPT_ID, tags: ["release"] });
  const v1 = await registry.createVersion(captured);
  const v2 = await registry.createVersion({
    ...captured,
    template: "You triage support tickets. Reply with exactly one word: billing, bug or other."
  });
  return { v1, v2 };
}
```

`createPromptVersionFromAgentSpec` turns an agent spec into the input for a version:

- the template is the agent's instructions, and the role is `system`;
- the model is the agent's model;
- the tags are `agent-instructions` plus yours;
- the metadata records the agent id, its tools, skills and handoffs, memory settings and sandbox mode.

`registry.createVersion` numbers versions per `promptId`. Each new version gets the next number and a `previousVersionId` that points at the one before. Its `id` is `promptv_` plus a hash of the prompt id, the version number and a fingerprint of the content, with no timestamp, which is why the ids above are stable.

Version 2 spreads the captured input and replaces only `template`, so `diffPromptVersions` reports exactly one change: `{ path: "$.template", status: "changed", before, after }`. The diff compares the prompt id, name, role, template, model, variables, tags and metadata, never the version number, id, label, author or creation time.

<details><summary>Source</summary>

Capturing a spec: `packages/core/src/prompts.ts:326-366`. Numbering, the id and `previousVersionId`: `packages/core/src/prompts.ts:296-324`, `packages/core/src/prompts.ts:670-681`. What the diff compares: `packages/core/src/prompts.ts:439-454`, `packages/core/src/prompts.ts:683-694`.

</details>

### 3. A message template with variables

<!-- include: examples/cookbook/10-prompt-versioned-agent/index.mjs#L63-L73 -->
```js
// 3. A second prompt for the user message. {{placeholders}} become variables; `plan` has a default,
//    and `ticket` has none, so rendering without a ticket throws.
export async function publishMessageTemplate(registry) {
  return registry.createVersion({
    promptId: MESSAGE_PROMPT_ID,
    name: "Ticket message",
    role: "user",
    template: "Ticket from a {{plan}} customer:\n{{ticket}}",
    variables: [{ name: "plan", defaultValue: "free" }]
  });
}
```

Every `{{name}}` in a template is a variable, and a variable you do not declare is a required string. A declared variable can have a `type` (`string`, `number`, `boolean` or `json`), a `description` and a `defaultValue`; a variable with a default is optional unless you set `required: true`.

`renderPromptVersion` fills the values, applies defaults and coerces each value to its type. It returns the text as `rendered`, with `values`, `usedVariables` and `defaultedVariables`. It throws `Missing required prompt variables: …` before anything reaches a model, which is how the test proves a missing ticket costs no model call.

<details><summary>Source</summary>

Variables from the template, and their defaults: `packages/core/src/prompts.ts:13-32`, `packages/core/src/prompts.ts:569-611`. Rendering: `packages/core/src/prompts.ts:390-436`.

</details>

### 4. Run on a chosen version

<!-- include: examples/cookbook/10-prompt-versioned-agent/index.mjs#L75-L86 -->
```js
// 4. Run on a chosen version: the latest by default, or any version by id (a pin or a rollback).
//    applyPromptVersionToAgentSpec swaps the instructions in and records the version on the spec.
export async function triage({ model, registry, ticket, plan, versionId }) {
  const version = versionId !== undefined ? await registry.getVersion(versionId) : await registry.latestVersion(PROMPT_ID);
  const spec = applyPromptVersionToAgentSpec(triageAgent(model).spec, version);
  const message = renderPromptVersion(await registry.latestVersion(MESSAGE_PROMPT_ID), {
    ticket,
    ...(plan !== undefined ? { plan } : {})
  });
  const result = await runAgent({ spec, tools: [] }, message.rendered, { providers: [model] });
  return { answer: result.content, version: version.version, versionId: spec.metadata.promptVersionId, message };
}
```

`applyPromptVersionToAgentSpec` returns a new spec whose `instructions` are the version's template. It also switches `model` to the version's model when the version has one, and records `promptVersionId`, `promptId` and `promptFingerprint` in the spec's `metadata`. A version with a `label` sets the spec's `version` to it.

`latestVersion(promptId)` gives you the newest version, which is how you roll forward. `getVersion(id)` gives you any one version, which is how you pin one or roll back. The test checks that the model's system message is the chosen template, character for character. `runAgent` accepts the applied spec as `{ spec, tools }`, the same shape `agent()` returns.

<details><summary>Source</summary>

`packages/core/src/prompts.ts:368-388`.

</details>

### 5. The same history from the CLI

`FilePromptRegistry` keeps every version in one JSON file, `{ "version": 1, "versions": [...] }`. Each `createVersion` takes a lock on `<file>.lock`, re-reads the file, numbers the new version, and writes the file again through a temporary file. Every `getVersion`, `latestVersion` and `listVersions` reads the file afresh, so registries in other processes, `omega prompt` included, share it and keep each other's versions.

`omega prompt` works on the same file. Its store defaults to `.omega/prompts.json` in the current directory, and `--store` points it anywhere. Keep the recipe's store, then read and extend it:

<!-- verified-by: examples/cookbook/10-prompt-versioned-agent/index.test.mjs -->
```bash
STORE="$(mktemp -d)/prompts.json"
node examples/cookbook/10-prompt-versioned-agent/index.mjs --store "$STORE" > /dev/null
node packages/cli/dist/index.js prompt list --store "$STORE"
node packages/cli/dist/index.js prompt diff --from promptv_eac7f5920498d5a2 --to promptv_c8cb0752d7dcc723 --store "$STORE"
node packages/cli/dist/index.js prompt render latest --prompt-id ticket-message --var ticket="Where is my invoice?" --store "$STORE"
node packages/cli/dist/index.js prompt version --prompt-id support-triage --name "Support triage instructions" \
  --template "You triage support tickets. Reply with exactly one word: billing, bug, account or other." --store "$STORE"
node packages/cli/dist/index.js prompt get latest --prompt-id support-triage --store "$STORE"
```

<!-- output-of: STORE="$(mktemp -d)/prompts.json" && node examples/cookbook/10-prompt-versioned-agent/index.mjs --store "$STORE" > /dev/null && node packages/cli/dist/index.js prompt list --store "$STORE" && node packages/cli/dist/index.js prompt diff --from promptv_eac7f5920498d5a2 --to promptv_c8cb0752d7dcc723 --store "$STORE" && node packages/cli/dist/index.js prompt render latest --prompt-id ticket-message --var ticket="Where is my invoice?" --store "$STORE" && node packages/cli/dist/index.js prompt version --prompt-id support-triage --name "Support triage instructions" --template "You triage support tickets. Reply with exactly one word: billing, bug, account or other." --store "$STORE" && node packages/cli/dist/index.js prompt get latest --prompt-id support-triage --store "$STORE" -->
```text
promptv_eac7f5920498d5a2 v1 support-triage Support triage instructions
promptv_c8cb0752d7dcc723 v2 support-triage Support triage instructions
promptv_2ececb5bb07a2d35 v1 ticket-message Ticket message
prompt diff changed (1 changes)
changed $.template
Ticket from a free customer:
Where is my invoice?
prompt promptv_fbcfaaa6c2940e48 v3 stored (support-triage)
promptv_fbcfaaa6c2940e48 v3 support-triage
You triage support tickets. Reply with exactly one word: billing, bug, account or other.
```

The CLI has six subcommands, `from-spec`, `version`, `list`, `get`, `render` and `diff`, and `--json` gives machine output. The test publishes version 3 this way, then checks that the agent's next run, through the registry it opened before the CLI wrote, shows the model version 3.

<details><summary>Source</summary>

The file registry: `packages/core/src/prompts.ts:223-289`, `packages/core/src/file-store-lock.ts:50-79`. The CLI's default store and subcommands: `packages/cli/src/prompt-command.ts:36`, `packages/cli/src/prompt-command.ts:55-85`.

</details>

## What the test checks

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- version 1 holds the agent's instructions, model, tags and agent id; version 2 links back to it, and their diff is exactly one `$.template` change;
- the model's system message is version 2's template on the latest run and version 1's after the rollback, and the answers follow the instructions;
- the message template defaults `plan` to `free`, accepts `plan: "pro"`, and refuses a missing `ticket` before any model call;
- a new version of a prompt does not inherit the variables or defaults of the one before;
- applying a captured version also switches the agent to the model recorded in it;
- a fresh `FilePromptRegistry` reloads every version from the file;
- `omega prompt list`, `diff`, `get latest` and `render latest` read the recipe's store and print what is shown above, `render` without a required variable exits 1, and `omega prompt --help` shows `--store` on all six subcommands;
- a version published with `omega prompt version` is the next one the agent runs, and an older registry instance then writes version 4 after it in the registry file;
- `omega prompt version` without `--prompt-id` files the version under a different prompt, `prompt_support-triage`;
- `node examples/cookbook/10-prompt-versioned-agent/index.mjs --store <file>` exits 0, prints the output shown above and writes three versions.

## Limits

> [!WARNING]
> **Limits.**
> - A registry keeps no copy of the versions, so every read parses the whole file. That is what lets several writers share it.
> - A captured version pins the agent's model, and applying it switches the agent to that model. Applied where no provider has that id, the run fails with `No provider is registered for model …`.
> - `omega prompt version` without `--prompt-id` joins the prompt that already holds that `--name`, else files under `prompt_<slug of --name>` ([details](../../../docs/public-docs/components/prompts.md#promptversioncreateinput)).
> - Each version declares its own variables. Leave `variables` out of version 2, and a variable that had a default in version 1 becomes required.
> - `applyPromptVersionToAgentSpec` copies the template as it is and renders no `{{placeholders}}`, so keep instruction templates free of variables, or render the version first.

<details><summary>Source</summary>

Every read loads the file: `packages/core/src/prompts.ts:243-277`. The name-to-id rule: `packages/core/src/prompts.ts:545-560`. The template is copied, not rendered: `packages/core/src/prompts.ts:372-376`.

</details>

## Try this

- Add `Reply in {{language}}.` to the message template and `{ name: "language", defaultValue: "English" }` to its `variables`. Every rendered message now ends with that line, and `defaultedVariables` lists `language` until you pass one.
- In the main block, before the first `triage` call, publish version 3 with `registry.createVersion({ promptId: PROMPT_ID, name: "Support triage instructions", template: "You triage support tickets. Reply with exactly one word." })`. The `latest` line then reports `v3`.
- Pass `label: "2026.09"` to `createPromptVersionFromAgentSpec`. Both versions carry the label, because version 2 spreads the captured input, and every applied spec gets `version: "2026.09"`. The ids stay the same: the label is not part of the fingerprint.

## Next

<!-- cards -->
- [Version prompts](../../../docs/public-docs/how-to/models/version-prompts.md): capture, publish, run and roll back, step by step.
- [Prompts](../../../docs/public-docs/components/prompts.md): every version, variable and filter option, and the `omega prompt` CLI.
- [07 · Structured extraction](../07-structured-extraction/README.md): an extractor whose instructions you can version the same way.
- [03 · A spec-file agent, gated in CI](../03-cli-spec-agent/README.md): the agent as files, checked on every change.
<!-- /cards -->
