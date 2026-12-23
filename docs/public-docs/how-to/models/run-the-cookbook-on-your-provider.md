# Run the cookbook on your provider
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/models/prov/run-a-recipe-check.ts -->

Run a cookbook recipe on the model you use, from OpenAI to a local server. One environment variable names the model; the code does not change.

## When to use

- **See a recipe on a real model** before you copy it ([Run a recipe](#run-a-recipe)).
- **You compare vendors on the same task.** Change one variable, keep the code ([Variations](#variations)).
- **Free runs on your own machine.** Point the recipes at Ollama ([Any OpenAI-compatible server](#variations)).

<details><summary>Source</summary>

The live test runs recipe 01 on Ollama (`openai-compatible:qwen2.5:3b`) and Vertex AI, and the keyed commands when their keys are set, including recipe 23 on `openai:gpt-4o-mini`, directly and through OpenRouter. `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts`. CI does not run it. Recorded: both keyless runs called `get_weather` and answered "sunny, 24 degrees". `qwen2.5:3b` sometimes misreports the number, so the Ollama case checks only the tool call and "sunny". Keyed runs: not recorded.

</details>

## When not to use

- **Moving your own agent to another vendor.** Change its model string ([Switch providers](switch-providers.md)).
- **Tests in CI.** Keep the keyless scripted run ([Test without an API key](../production/test-without-an-api-key.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- A vendor key, a Vertex AI key file, or a local server such as Ollama.

## Steps

<!-- steps -->
### Name the model

Put the model in `OMEGA_LIVE_MODEL` as `<vendor>:<model>`. `OMEGA_LIVE_VERTEX=1` means Vertex AI (Gemini).

### Set the vendor's key

Each prefix reads one key variable. `createLiveModel` stops a keyless run and names the variable; `createProviderFromModel` in your own code does not.

### Run a recipe

Most recipes take their model from `liveOrScripted`: yours, behind a call cap, when `OMEGA_LIVE_MODEL` is set; their scripted model otherwise. Recipe 01's model:

<details><summary>Imports</summary>

<!-- include: examples/cookbook/01-first-agent/index.mjs#L10-L12 -->
```js
import { runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";
```

</details>

<!-- include: examples/cookbook/01-first-agent/index.mjs#L25-L40 -->
```js
// 2. A model. The scripted one asks for get_weather on its first call and answers on its second,
//    reading the tool result the runtime sent back. A live model decides both steps itself.
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-weather",
      turns: [
        { content: "", toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] },
        (request) => {
          const [weather] = lastToolOutputs(request);
          return { content: `In ${weather.output.city} today: ${weather.output.forecast}.` };
        }
      ]
    }
  });
}
```

> [!CAUTION]
> This calls the model you name and bills that vendor's account.

<!-- verified-by: examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/01-first-agent/index.mjs
```

### Log what it spends

Set `OMEGA_LIVE_SPEND_LOG` to a file, and [`withCallBudget`](../../reference/core/testing.md#withcallbudget) appends a JSON line per live call: recipe, model, count and usage.

<!-- /steps -->

<details><summary>Source</summary>

The spec: `packages/core/src/testing/live-model.ts:42-52`. The provider for each prefix, and the key check: `packages/core/src/testing/live-model.ts:126-166`. The variables each prefix needs: `packages/core/src/model-route-description.ts:86-125`. `createProviderFromModel`, whose provider id is the whole spec: `packages/core/src/models.ts:7221-7223`. It reads the key without checking it: `packages/core/src/models.ts:7200`, `packages/core/src/models.ts:7236-7237`. The call cap and the log: `packages/core/src/testing/call-budget.ts:59-142`.

</details>

## Check that it works

The check runs recipe 01 on each model below, with the vendors' real provider code and recorded replies. Nothing leaves your machine.

<!-- verified-by: examples/docs/how-to/models/prov/run-a-recipe.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/prov/run-a-recipe-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/prov/run-a-recipe-check.ts -->
```text
OMEGA_LIVE_MODEL=openai:gpt-4o-mini with OPENAI_API_KEY set
  2 calls to https://api.openai.com/v1/responses, key in the authorization header
  answer: In Lisbon today: sunny, 24 degrees.
OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 with ANTHROPIC_API_KEY set
  2 calls to https://api.anthropic.com/v1/messages, key in the x-api-key header
  answer: In Lisbon today: sunny, 24 degrees.
OMEGA_LIVE_MODEL=groq:openai/gpt-oss-120b with GROQ_API_KEY set
  2 calls to https://api.groq.com/openai/v1/chat/completions, key in the authorization header
  answer: In Lisbon today: sunny, 24 degrees.
OMEGA_LIVE_MODEL=openai-compatible:qwen2.5:7b-instruct with OMEGA_LIVE_BASE_URL set
  2 calls to <OMEGA_LIVE_BASE_URL>/chat/completions, no key
  answer: In Lisbon today: sunny, 24 degrees.
OMEGA_LIVE_MODEL=mistral:mistral-large-latest with no key: 0 calls
  OMEGA_LIVE_MODEL=mistral:mistral-large-latest needs MISTRAL_API_KEY. Set it, or unset OMEGA_LIVE_MODEL to run keyless.
```


## Variations

<!-- tabs sync=live-provider -->
<!-- tab: Other vendors -->
Only the key variable changes:

| Vendor | `OMEGA_LIVE_MODEL` | Key variable |
| --- | --- | --- |
| OpenAI | `openai:gpt-4o-mini` | `OPENAI_API_KEY` |
| Anthropic | `anthropic:claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |
| Google Gemini | `google:gemini-3.5-flash` | `GEMINI_API_KEY` (not `GOOGLE_API_KEY`) |
| Groq | `groq:openai/gpt-oss-120b` | `GROQ_API_KEY` |
| OpenRouter | `openrouter:qwen/qwen3-coder` | `OPENROUTER_API_KEY` |
| xAI | `xai:grok-4.3` | `XAI_API_KEY` |
| DeepSeek | `deepseek:deepseek-flash` | `DEEPSEEK_API_KEY` |
| Mistral | `mistral:mistral-large-latest` | `MISTRAL_API_KEY` |

Azure OpenAI, Cohere and models.dev vendors work too: [`describeModelRoute`](../../reference/core/testing.md#describemodelroute) names their variables.

> [!CAUTION]
> This bills your Anthropic account.

<!-- verified-by: examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts -->
```text title="Needs ANTHROPIC_API_KEY: run by the key-gated live test, not by CI"
ANTHROPIC_API_KEY=... OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 node examples/cookbook/12-approval-gated-ops-agent/index.mjs
```
<!-- tab: Any OpenAI-compatible server -->
Use `openai-compatible:` with the model name your server lists, and point `OMEGA_LIVE_BASE_URL` at its `/v1` root. Set `OMEGA_LIVE_API_KEY` only if the server wants a key.

<!-- verified-by: examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts -->
```text title="Run by the live test on Ollama, not by CI"
OMEGA_LIVE_MODEL=openai-compatible:qwen2.5:3b OMEGA_LIVE_BASE_URL=http://localhost:11434/v1 \
  node examples/cookbook/01-first-agent/index.mjs
```

Tool recipes need a model that calls tools; `qwen2.5:3b` does, but may misreport a number. For LM Studio and vLLM see [Use a local model](use-a-local-model.md); for provider base URLs, [Providers the CLI knows](../../integrations/models/index.md#providers-the-cli-knows).
<!-- tab: Vertex AI -->
Use `vertex:` with a key file. `OMEGA_VERTEX_PROJECT` and `OMEGA_VERTEX_LOCATION` override its project and `global`.

> [!CAUTION]
> This bills the key's Google Cloud project.

<!-- verified-by: examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts -->
```text title="Run by the live test, not by CI"
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json \
  node examples/cookbook/01-first-agent/index.mjs
```

`run-all.mjs --live` prefers nonempty `OMEGA_LIVE_MODEL` (including inherited values), otherwise Vertex AI. Force Vertex: `OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live`. [Vertex setup](use-vertex-ai.md) covers credentials.
<!-- tab: A team on several providers -->
Each agent can run on its own vendor: triage on Groq, billing on Anthropic, notes on OpenAI, sharing one memory store and one spend ledger.

<details><summary>Imports</summary>

<!-- include: examples/docs/how-to/models/prov/mixed-provider-desk.ts#L3-L13 -->
```ts
import {
  agent,
  createOmega,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  InMemoryMemoryStore,
  tool,
  type MemoryRecord,
  type ToolApprovalHandler
} from "@omega/core";
```

</details>

<!-- include: examples/docs/how-to/models/prov/mixed-provider-desk.ts#L15-L23 -->
```ts
// Step 1: a model per role, or OMEGA_LIVE_MODEL=<vendor>:<model> for every role.
export function deskModels(env: NodeJS.ProcessEnv = process.env) {
  const one = env.OMEGA_LIVE_MODEL; // (1)
  return {
    triage: one ?? "groq:openai/gpt-oss-120b", // (2)
    billing: one ?? "anthropic:claude-sonnet-4-6",
    notes: one ?? "openai:gpt-4o-mini"
  };
}
```

<!-- annotations -->
1. A vendor prefix here, not `vertex:` or `openai-compatible:`, puts every role on that model.
2. Otherwise each role has its own vendor.

<details><summary>Step 2: the billing tools and the refund policy</summary>

<!-- include: examples/docs/how-to/models/prov/mixed-provider-desk.ts#L25-L57 -->
```ts
// Step 2: the billing tools. A refund moves money, so it waits for the refund policy.
const INVOICES: Record<string, number[]> = { "INV-7": [19, 19], "INV-8": [240] };

const lookupInvoice = tool({
  name: "lookup_invoice",
  description: "The charges made for one invoice, in dollars.",
  inputSchema: { invoiceId: "string" },
  execute: ({ invoiceId }: { invoiceId: string }) => ({
    invoiceId,
    charges: INVOICES[invoiceId] ?? []
  })
});

const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an amount to the card an invoice was paid with.",
  inputSchema: { invoiceId: "string", amount: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } }, // (1)
  execute: ({ invoiceId, amount }: { invoiceId: string; amount: number }) => ({
    invoiceId,
    refunded: amount
  })
});

export const refundPolicy: ToolApprovalHandler = (request) => {
  const { invoiceId, amount } = request.arguments as { invoiceId: string; amount: number };
  const charges = INVOICES[invoiceId] ?? [];
  if (charges.filter((charge) => charge === amount).length > 1) { // (2)
    return { approved: true, reason: "A duplicate charge.", reviewerId: "refund-policy" };
  }
  const reason = "A manager reviews refunds that are not duplicates.";
  return { approved: false, reason, reviewerId: "refund-policy" };
};
```

<!-- annotations -->
1. Every refund asks the policy first.
2. Only a charge billed more than once is approved.

</details>

<!-- include: examples/docs/how-to/models/prov/mixed-provider-desk.ts#L59-L107 -->
```ts
// Step 3: three agents on three providers, one memory store and one spend ledger.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export function createDesk(models = deskModels()) {
  const ids = [...new Set(Object.values(models))];
  const priceTable = Object.fromEntries(ids.map((id) => [id, PRICE]));
  const ledger = createSpendBudgetLedger({
    id: "support-desk",
    policy: { maxRunUsd: 0.05, priceTable } // (1)
  });
  const providers = ids.map((id) =>
    createSpendBudgetedModelProvider(createProviderFromModel(id), ledger) // (2)
  );
  const memory = new InMemoryMemoryStore();
  const app = createOmega({
    providers,
    memory, // (3)
    approveTool: refundPolicy,
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Front desk: hand every billing question to billing with omega_handoff.",
        model: models.triage,
        tools: [], // (4)
        handoffs: ["billing"]
      }),
      agent({
        id: "billing",
        name: "Billing",
        instructions:
          "Look the invoice up, refund a duplicate charge with issue_refund, and answer in two " +
          "sentences. Follow what memory says about the customer.",
        model: models.billing,
        tools: [lookupInvoice, issueRefund],
        memory: { enabled: true, scopes: ["user"] } // (5)
      }),
      agent({
        id: "notes",
        name: "Case notes",
        instructions: "Write a one-line case note for the next agent who talks to this customer.",
        model: models.notes,
        tools: [],
        memory: { enabled: true, scopes: ["user"] }
      })
    ]
  });
  return { app, memory, ledger };
}
```

<!-- annotations -->
1. One ledger, with a placeholder price for each model id.
2. Each provider is built from its string and bound to the ledger.
3. One memory store for the whole app.
4. `handoffs` gives triage `omega_handoff`, its only tool.
5. Billing recalls the customer's notes.

Then run it from triage:

<!-- include: examples/docs/how-to/models/prov/mixed-provider-desk.ts#L109-L117 -->
```ts
// Step 4: run a conversation, then keep a note of it for the next one.
export async function main(question = "I was charged twice for invoice INV-7. Please refund it.") {
  const models = deskModels();
  const { app, memory, ledger } = createDesk(models);
  const remember = (content: string): Promise<MemoryRecord> => // (1)
    memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 1 });
  await remember("Ada asked that any refund for an invoice goes back to her original card.");

  const answer = await app.run("triage", question, { maxHandoffs: 1, userId: "ada" }); // (2)
```

<!-- annotations -->
1. Ada's note, stored before the run.
2. `maxHandoffs: 1` allows one hop; `userId` picks whose notes are recalled.

In CI it replays recorded replies in each vendor's wire format:

<!-- verified-by: examples/docs/how-to/models/prov/mixed-provider-desk.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/prov/mixed-provider-desk-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/models/prov/mixed-provider-desk-output.ts -->
```text
route: triage on groq:openai/gpt-oss-120b -> billing on anthropic:claude-sonnet-4-6
  recalled: Ada asked that any refund for an invoice goes back to her original card.
  lookup_invoice: {"invoiceId":"INV-7","charges":[19,19]}
  issue_refund: {"invoiceId":"INV-7","refunded":19}
  billing: I refunded the duplicate $19 charge on invoice INV-7 to your original card. It reaches your statement within five business days.
note on openai:gpt-4o-mini: INV-7: duplicate $19 charge refunded to the original card, as Ada prefers.
memory for ada: 2 notes
one ledger: 300 tokens, $0.002250 of $0.05
wire:
  1 call to https://api.groq.com/openai/v1/chat/completions, key in authorization
  3 calls to https://api.anthropic.com/v1/messages, key in x-api-key
  1 call to https://api.openai.com/v1/responses, key in authorization
```

With the three keys set, it runs on the three vendors:

> [!CAUTION]
> This bills your Groq, Anthropic and OpenAI accounts.

<!-- verified-by: examples/docs/how-to/models/prov/run-the-cookbook.live.test.ts -->
```text title="Needs three vendor keys: run by the key-gated live test, not by CI"
GROQ_API_KEY=... ANTHROPIC_API_KEY=... OPENAI_API_KEY=... \
  node --import tsx examples/docs/how-to/models/prov/mixed-provider-desk.ts
```
<!-- /tabs -->

<details><summary>Source</summary>

The local server provider: `packages/core/src/testing/live-model.ts:144-151`. The Vertex AI provider, thinking off: `packages/core/src/testing/live-model.ts:217-256`. `--live` without `OMEGA_LIVE_MODEL` requires `OMEGA_VERTEX_CREDS`: `examples/cookbook/run-all.mjs:54-58`. The `google:` route and its key variable: `packages/core/src/models.ts:6947`. A handoff is routed unless `maxHandoffs` is 0: `packages/core/src/framework.ts:1940-1945`. Recall searches the run's `userId` as the owner: `packages/core/src/contexts.ts:250`. A tool policy can require approval on every call: `packages/core/src/runtime.ts:11744-11747`, and `approveTool` answers it: `packages/core/src/runtime.ts:10965-10970`.

</details>

> [!WARNING]
> **Limits.**
> - CI runs every recipe with no key, and the checks above replay recorded replies. Only Vertex AI and Ollama have recorded live runs.
> - `run-all.mjs --live` runs every recipe on the model `OMEGA_LIVE_MODEL` names, or Vertex AI when unset. Recipe 03's live step runs `omega run --backend <vendor> --model <vendor>/<model>` for that model, and thirteen recipes have no live mode; each recipe's Run it section says so.
> - Only Vertex AI runs with thinking off. A `vendor:model` provider has no reasoning option, so pick a small model.
> - Built-in prices cover only `vertex:gemini-3.5-flash` and `vertex-maas:zai-org/glm-5-maas`. For every other model, recipe 09 uses illustrative rates.
> - On the `google:` route, a tool call Omega replays unsigned gets no placeholder thought signature, so a Gemini thinking model may refuse a handoff or society turn.

<details><summary>Source</summary>

`--live` sets `OMEGA_LIVE_VERTEX=1`: `examples/cookbook/run-all.mjs:113-123`. A set `OMEGA_LIVE_MODEL` wins over it: `packages/core/src/testing/live-model.ts:47-52`. Recipe 03's live step passes `--backend <vendor>` for the named model and `--backend vertex` otherwise: `examples/cookbook/03-cli-spec-agent/index.mjs:107-114`. The Vertex AI placeholder signature: `packages/core/src/vertex-auth.ts:281-285`; the `google:` route builds its provider without it: `packages/core/src/models.ts:7220-7237`. The options a `vendor:model` provider takes: `packages/core/src/models.ts:6975-7071`. The built-in price table: `packages/core/src/spend-budget.ts:109-127`. Recipe 09's illustrative rates: `examples/cookbook/09-budget-capped-agent/index.mjs:43-50`.

</details>

## If something goes wrong

- `OMEGA_LIVE_MODEL=openai:gpt-4o-mini needs OPENAI_API_KEY.`: set the variable it names, or unset `OMEGA_LIVE_MODEL` to run keyless.
- `Model provider openai:gpt-4o-mini failed: 401`: the vendor refused the key. See [failed: 401](../../help/troubleshooting/model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-401).
- `Live call budget: "…" may make at most 2 model call(s)`: the model took more turns than the recipe allows.
- `fetch failed` on a local server: nothing listens at `OMEGA_LIVE_BASE_URL`. See [TypeError: fetch failed](../../help/troubleshooting/model-provider-errors.md#typeerror-fetch-failed).

## Related

<!-- cards -->
- [The cookbook](../../../../examples/cookbook/README.md#keyless-and-live): every live setting, and the runner.
- [Use a local model](use-a-local-model.md): Ollama, LM Studio and vLLM in your own code.
- [Switch providers](switch-providers.md): move an agent to another vendor.
- [Model providers](../../integrations/models/index.md): what each vendor's route supports.
<!-- /cards -->
