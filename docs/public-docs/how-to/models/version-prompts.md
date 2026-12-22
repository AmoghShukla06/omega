# Version prompts
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/hm2/version-prompts.ts -->

Keep an agent's instructions as numbered versions in a file, run the latest or a pinned one, and roll back by pinning an older id.

## When to use

- **A prompt change must be reviewable.** Each version is numbered and diffable ([steps](#steps)).
- **A bad prompt must be undone fast.** Pin an older id; no deploy ([Review the history, then roll back](#review-the-history-then-roll-back)).
- **Traces must say which prompt ran.** The run records the version id ([Run the version you choose](#run-the-version-you-choose)).

<details><summary>Source</summary>

The live test captures and publishes both versions, then runs each on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/hm2/version-prompts.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI, v2 answered "billing" and v1, pinned, answered in a sentence naming the billing team. The OpenAI commands run in the same file when `OPENAI_API_KEY` is set; that run has not been recorded.

</details>

## When not to use

- **The prompt lives in code reviewed with the rest.** Keep it in the agent file ([Define an agent in files](../agents/define-an-agent-in-files.md)).
- **You are comparing two prompts on data.** Run an experiment ([Run an experiment](../production/run-an-experiment.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- An OpenAI key in `OPENAI_API_KEY` for a real run. The check needs none.
- The `omega` command for the review step. See [Run it from your checkout](../../get-started/cli.md#run-it-from-your-checkout).
- Read [Prompts](../../components/prompts.md) for versions, variables and message templates.

## Steps

<!-- steps -->
### Capture what runs today as version 1

Start the history with the instructions the agent ships with, so a version is available for rollback. `FilePromptRegistry` keeps every version in one JSON file.

<!-- include: examples/docs/how-to/models/hm2/version-prompts.ts#L3-L23 -->
```ts
import {
  FilePromptRegistry,
  agent,
  applyPromptVersionToAgentSpec,
  createPromptVersionFromAgentSpec,
  runAgent
} from "@omega/core";

export const triage = agent({
  id: "support-triage",
  name: "Support triage",
  instructions: "Say which team should handle the ticket and why, in one sentence.",
  model: "openai:gpt-4o-mini"
});

export async function captureCurrent(store = ".omega/prompts.json") {
  const prompts = new FilePromptRegistry(store); // (1)
  return prompts.createVersion(
    createPromptVersionFromAgentSpec(triage.spec, { promptId: "support-triage" }) // (2)
  );
}
```

<!-- annotations -->
1. `.omega/prompts.json` is also where `omega prompt` looks by default, so the CLI sees the same history.
2. The agent's instructions become the template, with role `system`. The agent's model, tools and id are recorded too.

Run it from the repository root. It writes `.omega/prompts.json` and prints `v1 promptv_1d213330e56ef2c6`:

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.test.ts -->
```bash
node --import tsx examples/docs/how-to/models/hm2/version-prompts.ts capture
```

### Publish a new version

Give the new version the same `promptId`. It is numbered one after the latest, and it points back at it.

<!-- include: examples/docs/how-to/models/hm2/version-prompts.ts#L25-L31 -->
```ts
export async function publishEdit(store = ".omega/prompts.json") {
  const prompts = new FilePromptRegistry(store);
  return prompts.createVersion({
    ...createPromptVersionFromAgentSpec(triage.spec, { promptId: "support-triage" }), // (1)
    template: "Reply with exactly one word: billing, bug or other." // (2)
  });
}
```

<!-- annotations -->
1. The same input as version 1, so the two differ only where you change them.
2. `diffPromptVersions(v1, v2)` reports exactly one change, `$.template`.

Run it once. It prints `v2 promptv_176a91d63a855c44`; each run of either command adds a version.

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.test.ts -->
```bash
node --import tsx examples/docs/how-to/models/hm2/version-prompts.ts publish
```

### Run the version you choose

`PROMPT_VERSION` is a name this example chose; Omega does not read it.

<!-- include: examples/docs/how-to/models/hm2/version-prompts.ts#L33-L54 -->
```ts
export async function main(store = ".omega/prompts.json", pinned = process.env.PROMPT_VERSION) {
  const prompts = new FilePromptRegistry(store);
  const version = pinned // (1)
    ? await prompts.getVersion(pinned)
    : await prompts.latestVersion("support-triage");
  if (version === undefined) throw new Error(`No prompt version ${pinned ?? "for support-triage"}`);

  const spec = applyPromptVersionToAgentSpec(triage.spec, version); // (2)
  const result = await runAgent({ ...triage, spec }, "I was charged twice this month.");
  console.log(`v${version.version} ${version.id}: ${result.content}`); // (3)
  return { version, result };
}

if (process.argv[1] === import.meta.filename) {
  const step = process.argv[2]; // (4)
  if (step === "capture" || step === "publish") {
    const version = step === "capture" ? await captureCurrent() : await publishEdit();
    console.log(`v${version.version} ${version.id}`);
  } else {
    await main();
  }
}
```

<!-- annotations -->
1. With no pin, the highest-numbered version. With a pin, that exact version, whatever came after it.
2. A copy of the agent whose instructions are the version's template, sent to the model as written.
3. The run's output records which version ran, as `result.metadata.promptVersionId`, and so does its `run.started` trace event.
4. `capture` and `publish` run steps 1 and 2; no argument runs the agent.

### Review the history, then roll back

List the versions and diff two, from the same directory. Then pin the old id: the next run uses it. Use the ids your list prints.

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.test.ts -->
```bash
omega prompt list
omega prompt diff --from promptv_1d213330e56ef2c6 --to promptv_176a91d63a855c44
```

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
PROMPT_VERSION=promptv_1d213330e56ef2c6 node --import tsx examples/docs/how-to/models/hm2/version-prompts.ts
```
<!-- /steps -->

<details><summary>Source</summary>

`FilePromptRegistry`, its lock and its re-read on every call: `packages/core/src/prompts.ts:215-289`. Numbering, the link to the previous version and the content-hash id: `packages/core/src/prompts.ts:296-324`. `createPromptVersionFromAgentSpec`: `packages/core/src/prompts.ts:326-366`. `applyPromptVersionToAgentSpec`: `packages/core/src/prompts.ts:368-388`. `diffPromptVersions`: `packages/core/src/prompts.ts:439-454`. The CLI's default store: `packages/cli/src/prompt-command.ts:36`.

</details>

## Check that it works

The check runs every step in a temporary store on recorded OpenAI replies; the test runs the commands above in an empty directory:

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/version-prompts-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/hm2/version-prompts-check.ts -->
```text
v2 promptv_176a91d63a855c44: billing
v1 promptv_1d213330e56ef2c6: Billing should take this one: the customer was charged twice.
$ omega prompt list
promptv_1d213330e56ef2c6 v1 support-triage Support triage instructions
promptv_176a91d63a855c44 v2 support-triage Support triage instructions
$ omega prompt diff --from promptv_1d213330e56ef2c6 --to promptv_176a91d63a855c44
prompt diff changed (1 changes)
changed $.template
```

Version 2 asks for one word and version 1 for a sentence, and the answers follow. An id is a hash of the prompt id, number and content.

## Variations

<!-- tabs -->
<!-- tab: Publish from the CLI -->
Anyone with the store can publish a version with `omega prompt version`. Pass `--prompt-id` so it joins the existing prompt. `--model` is optional; if you pass it, pass the model the agent runs.

<!-- verified-by: examples/docs/how-to/models/hm2/version-prompts.test.ts -->
```bash
omega prompt version --prompt-id support-triage --name "Support triage instructions" \
  --model openai:gpt-4o-mini --template "Reply with one word: billing, bug, account or other."
```
<!-- tab: Pin by tag -->
Tag the version you release, for example `tags: ["prod"]` at `createVersion`, and pick it with `listVersions({ promptId, tag: "prod", limit: 1 })`. Tags are fixed when a version is created. See [Send a message template](../../components/prompts.md#send-a-message-template).
<!-- tab: Share across processes -->
Several processes, and `omega prompt`, can write one store: each write takes a lock file beside it and re-reads the file first, and every read goes to the file. See [Keep versions in a file](../../components/prompts.md#keep-versions-in-a-file).
<!-- /tabs -->

> [!WARNING]
> **Limits.**
> - A captured version records the agent's model, and applying it switches the agent back to that model. Publish versions with the model you run, or none.
> - A version without `promptId` (or `--prompt-id`) joins the prompt holding that name, if any. See [PromptVersionCreateInput](../../components/prompts.md#promptversioncreateinput).
> - The template is applied as written: `{{placeholders}}` in instructions are not filled in.

<details><summary>Source</summary>

The version's model replaces the agent's, and the template is copied unrendered: `packages/core/src/prompts.ts:372-381`. A registry has no method that changes a stored version: `packages/core/src/prompts.ts:152-161`. `tag` and `limit`, which keeps the highest-numbered matches: `packages/core/src/prompts.ts:136-146`. The CLI's `version` flags: `packages/cli/src/prompt-command.ts:103-116`.

</details>

## If something goes wrong

- `No prompt version <id>` comes from the example, when the pinned id is not in the store. Check it with `omega prompt get <id>`, and the store path with `--store`.
- `Agent contract blocked:`, then `$.model: No provider is registered for model '<model>'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.`, after a rollback: the version recorded a model that none of your `providers` has as its id. See [No provider is registered for model](../../help/troubleshooting/models-and-keys.md#agent-contract-blocked-model-no-provider-is-registered-for-model-gpt-4o-mini).
- Two histories where you expected one: a version went to another prompt id. `omega prompt list` shows each version's prompt id.

<details><summary>Source</summary>

The contract error and its two lines: `packages/core/src/agent-contract.ts:1007-1013`, `packages/core/src/agent-contract.ts:483`. The CLI's list line, with the prompt id: `packages/cli/src/prompt-command.ts:155`.

</details>

## Related

<!-- cards -->
- [Prompts](../../components/prompts.md): every field of a version, variables, diffs and the `omega prompt` CLI.
- [Cookbook 10](../../../../examples/cookbook/10-prompt-versioned-agent/README.md): a prompt-versioned agent with a message template.
- [CLI reference: `omega prompt`](../../reference/cli.md#omega-prompt): every subcommand and flag.
<!-- /cards -->
