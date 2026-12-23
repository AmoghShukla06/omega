# Cost and budgets
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk,cli -->

A spend budget caps tokens or US dollars before each model call, refusing over-budget requests before sending. Read [Models and providers](../components/models-and-providers.md) first.

<!-- glance -->
- **Import:** `import { runAgent, createSpendBudgetLedger, createSpendBudgetedModelProvider } from "@omega/core"` (`@omega/sdk` exports the same `runAgent`)
- **Package:** `@omega/core`
- **Evidence:** tested in CI against fixture responses (wire replay)
- **Run it:** `pnpm docs:snippets --only production/cost-and-budgets`
- **Errors:** `OmegaSpendBudgetExceededError`, and the rest in [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **A run must not pass a dollar or token cap.** Set `spendBudget` with your vendor's prices ([Smallest working example](#smallest-working-example)).
- **Many runs share one budget, such as a user's day.** Share one ledger ([Share one budget across runs](#share-one-budget-across-runs)).
- **A router picks cheaper models first.** It still stays under the cap ([Routers under a budget](#routers-under-a-budget)).
- **You want to see what a run cost.** Read its usage ([What a run reports](#what-a-run-reports)).

<details><summary>Source</summary>

`examples/docs/production/cost-and-budgets/budget.live.test.ts` runs the smallest example on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/production/cost-and-budgets/budget.live.test.ts`. CI does not run it. The test asserts that at least one call is settled, that the run's priced usage is above zero and under the $0.01 cap, and that a $0.000001 cap is refused with `dimension: "usd"` before any call reaches the model. The caps and charges depend on the prompt and the model's reply, so they change from run to run. In one recorded run on Gemini 3.5 Flash through Vertex AI, at the page's placeholder prices, two calls reserved output caps of 259 and 77 tokens (76 in another run) and settled at $0.000680 and $0.000625. A keyless test in the same file checks that its copy still matches the example, and CI runs that one.

</details>

## When not to use

- **Keeping a model on topic or safe.** A budget caps spend, not behaviour ([Security](security-guardrails.md#guardrails)).
- **Capping turns, not money.** Use `maxTurns` ([Agent options](../components/agents-options.md#turn-limits-maxturns-and-unboundedturns)).
- **Billing your customers.** Budgets use [the prices you pass](#spendbudget); reconcile with your vendor's invoice.

## Smallest working example

One run under a cap of 1 US cent, priced from your own price table. The trace shows what the budget did on each model call:

<!-- include: examples/docs/production/cost-and-budgets/budgeted-run.ts#L3-L38 -->
```ts
import { InMemoryTraceSink, runAgent, tool } from "@omega/core";

// Your vendor's price per million tokens. These are placeholder rates, not any vendor's.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    {
      spendBudget: { maxRunUsd: 0.01, priceTable: { "openai:gpt-4o-mini": PRICE } }, // (1)
      trace
    }
  );
  for (const event of trace.events) {
    if (event.kind === "model.spend_budget.reserved") { // (2)
      console.log(`reserved: output cap ${event.data.maxOutputTokens}`);
    } else if (event.kind === "model.spend_budget.settled") { // (3)
      console.log(`settled:  charged $${Number(event.data.costUsd).toFixed(6)}`);
    }
  }
  console.log(`usage: ${JSON.stringify(result.usage)}`); // (4)
  return result;
}
```

<!-- annotations -->
1. `spendBudget` is an option of `runAgent` and `createOmega`. Omega ships prices for Vertex AI only, so a budget on any other vendor needs a `priceTable` entry for the model.
2. Before each call, the budget reserves the call's worst case and sends the call with an output cap it can pay for.
3. After each call, it charges what the vendor reported and releases the rest of the reservation.
4. `usage` sums every call of the run. Under a budget it also carries `costUsd`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/budgeted-run-output.ts -->
```text
reserved: output cap 372
settled:  charged $0.000450
reserved: output cap 283
settled:  charged $0.000450
usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0.0009}
```

The agent called twice (`lookup_order`, then answering), each capped via `max_output_tokens` and charged at reported usage.

Connection drops after processing can trigger retries and double-billing; cap `maxRetries` with `spendBudget`.

## Options

`spendBudget` takes an `OmegaSpendBudgetPolicy`. A ledger you share between runs takes `OmegaSpendBudgetLedgerOptions`. Route optimization and route policies, which choose between providers from traced runs, take the last four types on this page.

### `spendBudget`

<!-- fields: OmegaSpendBudgetPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `maxRunTokens` | `number` | No | — | Token limit for one run. Before each model call, the tokens spent so far plus the call's estimate (its input plus `reserveOutputTokens`) must not exceed it. |
| `maxRunUsd` | `number` | No | — | Cost limit for one run, in US dollars, checked before each model call like `maxRunTokens`. A model with no price entry cannot be checked: `block` mode refuses the call. |
| `reserveOutputTokens` | `number` | No | — | Per-call generated-token reserve and, in hard mode, provider-side cap (including reasoning). Unset in hard mode: derive 1,024–8,192 from a declared output limit; an undeclared reasoning route gets 8,192, other undeclared routes 1,024. Remaining affordability can lower any cap. An explicit request maxOutputTokens takes precedence. Warn-mode estimates retain the 1,024 fallback. |
| `priceTable` | `Readonly<Record<string, OmegaModelPrice>>` | No | — | Authoritative per-model USD overrides. When supplied, missing/invalid entries fail closed. |
| `mode` | `"block"` \| `"warn"` | No | `"block"` | `block` (default) throws fail-closed; `warn` allows the call and only signals. |

<!-- /fields -->

Every example below runs the same order-support agent under one budget, with OpenAI's recorded replies, and prints what the budget did to each call. This helper does the run and the printing:

<details><summary>The helper the examples share</summary>

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/run-under.ts#L3-L48 -->
```ts
import {
  InMemoryTraceSink,
  OmegaSpendBudgetExceededError,
  runAgent,
  tool,
  type OmegaSpendBudgetPolicy
} from "@omega/core";

export const PRICES = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

/** What one budget did: the cap each call was reserved with, and the refusal, if any. */
export async function runUnder(spendBudget: OmegaSpendBudgetPolicy): Promise<string> {
  const trace = new InMemoryTraceSink();
  const agent = {
    name: "Order support",
    instructions: "Call lookup_order, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };
  const caps = () =>
    trace.events
      .filter((event) => event.kind === "model.spend_budget.reserved")
      .map((event) => event.data.maxOutputTokens)
      .join(", ");
  try {
    const result = await runAgent(agent, "Where is order A-1042?", { spendBudget, trace });
    const cost = result.usage?.costUsd;
    const warned = trace.events.filter((e) => e.kind === "model.spend_budget.warned").length;
    const parts = ["answered", caps() === "" ? "no caps" : `caps ${caps()}`];
    if (warned > 0) parts.push(`${warned} warnings`);
    parts.push(cost === undefined ? "no cost" : `cost $${cost.toFixed(6)}`);
    return parts.join("; ");
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
    const call = trace.events.filter((e) => e.kind === "model.spend_budget.reserved").length + 1;
    const { dimension, limit, projected } = error;
    return `refused before call ${call}: ${dimension}, limit ${limit}, projected ${projected}`;
  }
}
```

</details>

**`maxRunUsd` and `maxRunTokens`** are the limits. Before each call the runtime adds the call's worst case to what the run has spent, and refuses the call when the total passes a limit. The worst case is an upper bound on the input plus the output the call is allowed. Omitted, that dimension is not limited; a policy needs at least one of them in `block` mode.

- `maxRunUsd` needs a price for the model. Without one, `block` mode refuses the first call.
- `maxRunTokens` counts tokens, but in `block` mode it still needs a price for the model: an unpriced paid model is refused with `dimension: "capability"`.
- With both set, the first limit crossed decides, and the error names it.

Set a USD limit to cap cost, and a token limit to cap context growth on a long run. A limit smaller than one call's worst case refuses every run.

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/limits.ts#L6-L12 -->
```ts
export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "maxRunUsd 0.01": { maxRunUsd: 0.01, priceTable: PRICES }, // (1)
  "maxRunUsd 0.0035": { maxRunUsd: 0.0035, priceTable: PRICES },
  "maxRunTokens 2000": { maxRunTokens: 2000, priceTable: PRICES }, // (2)
  "maxRunTokens 800": { maxRunTokens: 800, priceTable: PRICES },
  "both": { maxRunUsd: 0.05, maxRunTokens: 800, priceTable: PRICES } // (3)
};
```

<!-- annotations -->
1. A cent covers both calls. 0.35 of a cent covers the first call only.
2. Each call's input bound and its output cap count against the token limit.
3. With both limits, the token limit is crossed first.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/output.ts limits -->
```text
maxRunUsd 0.01:    answered; caps 372, 283; cost $0.000900
maxRunUsd 0.0035:  refused before call 2: usd, limit 0.0035, projected 0.004345
maxRunTokens 2000: answered; caps 1024, 1024; cost $0.000900
maxRunTokens 800:  refused before call 2: tokens, limit 800, projected 836
both:              refused before call 2: tokens, limit 800, projected 836
```

The input bound is deliberately high: it counts each byte of the serialized request as a token, plus a small framing allowance (64 tokens a request, 8 a message, 4 a part, 24 a call and a tool), and 400 more on Anthropic and Bedrock when the request declares tools, because those vendors add their own tool prompt. So a budget refuses sooner than the invoice would require, not later. The overcount is largest for a short prompt: on GPT-4.1 a one-line request is bounded at 205 tokens and billed as 21; with a tool, 484 and 59. Set `reserveOutputTokens` to the answer length you need.

**`reserveOutputTokens`** is the generated output each call's worst case reserves, and in `block` mode also the cap the call is sent with. Unset, a declared output limit derives an allowance between 1,024 and 8,192. Without a valid declaration, an affirmatively reasoning-capable route receives 8,192 combined reasoning-and-answer tokens; other routes retain 1,024. When the rest of the budget cannot pay for the whole reserve, the cap shrinks to what it can pay for. Explicit request and policy caps still win.

A nonempty answer stopped by the provider at its output limit returns `outputTruncation: { reason: "output_limit", providerStopReason }`, with the verbatim stop. CLI/chat/TUI show **truncated: output limit**; run/turn records and terminal receipts retain the outcome. The answer is not silently treated as complete. Headroom cannot guarantee an answer fits, and no text continuation is purchased automatically. See the [configuration reference](../reference/configuration.md#hard-budget-output-allowance) for precedence and result semantics.

Lower it to fit more calls into a budget; raise it when answers are long. An answer stops at its call's cap, so a reserve that is too small cuts answers off. A reasoning model can spend the whole cap thinking and return nothing. `0` or a fraction is refused with a `RangeError` before any call.

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/reserve-output-tokens.ts#L6-L11 -->
```ts
export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "$0.05, default (1024)": { maxRunUsd: 0.05, priceTable: PRICES }, // (1)
  "$0.05, 256": { maxRunUsd: 0.05, reserveOutputTokens: 256, priceTable: PRICES },
  "1600 tokens, default": { maxRunTokens: 1600, priceTable: PRICES }, // (2)
  "1600 tokens, 256": { maxRunTokens: 1600, reserveOutputTokens: 256, priceTable: PRICES }
};
```

<!-- annotations -->
1. A roomy budget: every call is sent with the full reserve.
2. A token budget: the default reserve leaves room for less on the second call, and a smaller reserve fits both calls whole.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/output.ts reserve-output-tokens -->
```text
$0.05, default (1024): answered; caps 1024, 1024; cost $0.000900
$0.05, 256:            answered; caps 256, 256; cost $0.000900
1600 tokens, default:  answered; caps 1024, 765; cost $0.000900
1600 tokens, 256:      answered; caps 256, 256; cost $0.000900
```

**`priceTable`** maps a provider id (the `vendor:model` string for the built-in vendors) to its price per million input and output tokens. A table you pass is the only source of prices: a model it does not list is refused, even one the built-in table knows. Omitted, the built-in table in `OMEGA_KNOWN_MODEL_PRICES` applies. It lists Vertex AI Gemini 3.5 Flash and GLM-5 on Vertex AI model-as-a-service (`vertex-maas:zai-org/glm-5-maas`). GLM-5 is priced on the global route only: Google publishes no regional rate for it, so an id naming a region is unpriced.

Put your contracted rates in the table, and keep it next to the code that sets the budget. A price above the real one makes the cap stricter, not looser. In `block` mode, an entry with a rate of 0, a negative rate or a non-number is refused with a `RangeError` when the run starts.

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/price-table.ts#L10-L28 -->
```ts
const rates = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "listed": { maxRunUsd: 0.05, priceTable: { "openai:gpt-4o-mini": rates } },
  "not listed": { maxRunUsd: 0.05, priceTable: { "anthropic:claude-sonnet-4-6": rates } }, // (1)
  "no table": { maxRunUsd: 0.05 } // (2)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, budget] of Object.entries(BUDGETS)) {
    lines.push(`${`${label}:`.padEnd(12)}${await runUnder(budget)}`);
  }
  lines.push(`built-in:   ${Object.keys(OMEGA_KNOWN_MODEL_PRICES).length} models (including openai:gpt-4o-mini, vertex:gemini-3.5-flash)`);
  const regional = knownModelPrice("vertex:gemini-3.5-flash@europe-west4"); // (3)
  lines.push(`regional:   ${JSON.stringify(regional)}`);
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. The table prices another model, so this one cannot be checked and its first call is refused.
2. No table: the built-in prices apply, and they do not know `openai:gpt-4o-mini`.
3. `knownModelPrice` also prices a regional Vertex AI id, at the regional rate. Its `cacheReadPerMillionUsd` is the rate for prompt tokens that Vertex AI reads from its cache, a tenth of the input rate.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/output.ts price-table -->
```text
listed:     answered; caps 1024, 1024; cost $0.000900
not listed: refused before call 1: usd, limit 0.05, projected 0
no table:   answered; caps 1024, 1024; cost $0.000027
built-in:   134 models (including openai:gpt-4o-mini, vertex:gemini-3.5-flash)
regional:   {"inputPerMillionUsd":1.65,"outputPerMillionUsd":9.9,"cacheReadPerMillionUsd":0.165}
```

**`mode`** chooses what happens at a limit. The default, `"block"`, reserves, caps and refuses as above, and throws `OmegaSpendBudgetExceededError`. With `"warn"`, every call goes out with no output cap, each overrun records a `model.spend_budget.warned` trace event, and nothing is priced, so `usage` has no `costUsd`.

Use `"warn"` to measure a budget on real traffic before you enforce it. Its estimate is rougher than the block-mode bound (characters divided by four), and it does not stop a run. `"warn"` also skips the checks that refuse a helper which calls models the budget cannot see ([Budgets and helpers that call models](#budgets-and-helpers-that-call-models)).

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/mode.ts#L6-L10 -->
```ts
export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "block": { maxRunTokens: 400, priceTable: PRICES }, // (1)
  "warn": { maxRunTokens: 400, priceTable: PRICES, mode: "warn" }, // (2)
  "warn, within the limit": { maxRunUsd: 1, priceTable: PRICES, mode: "warn" }
};
```

<!-- annotations -->
1. The first call's worst case alone passes 400 tokens, so nothing is sent.
2. The same limit as a warning: both calls go out, uncapped, with one warning each.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetPolicy/output.ts mode -->
```text
block:                  refused before call 1: tokens, limit 400, projected 513
warn:                   answered; no caps; 2 warnings; no cost
warn, within the limit: answered; no caps; no cost
```

[Run your first agent on a real model](../get-started/first-real-model.md#3-see-what-the-cap-does) runs nine budgets against the quickstart agent, and the tests of every example above check the caps that reached the vendor.

<details><summary>Source</summary>

The policy and its defaults (`packages/core/src/spend-budget.ts:149-175`). The block-mode reservation: a priced input bound, output caps from each limit and the reserve, and the refusals (`packages/core/src/spend-budget.ts:884-921`). The input bound counts the UTF-8 bytes of the provider's serialized request plus a framing allowance (`packages/core/src/spend-budget.ts:265-288`, `packages/core/src/provider-framing.ts:6-30`, `packages/core/src/models.ts:2469-2513`). Built-in and table prices (`packages/core/src/spend-budget.ts:124-138`, `packages/core/src/spend-budget.ts:666-673`, `packages/core/src/spend-budget.ts:1005-1025`). The reserve's precedence and its derivation from a provider's declared limit (`packages/core/src/spend-budget.ts:1476-1500`, `packages/core/src/model-output-reserve.ts:53-78`). Policy validation (`packages/core/src/spend-budget.ts:1502-1523`). Warn mode's estimate and events (`packages/core/src/spend-budget.ts:215-242`, `packages/core/src/spend-budget.ts:454-461`, `packages/core/src/runtime.ts:5418-5425`, `packages/core/src/runtime.ts:5640-5657`).

</details>

### Shared ledgers

`createSpendBudgetLedger(options)` creates a ledger that outlives one run, and `createSpendBudgetedModelProvider(provider, ledger)` binds a provider to it. Every call through a bound provider reserves and settles against that one ledger, whichever run or helper makes it.

A third argument, `{ signal }`, takes an `AbortSignal` that is joined to each call's own signal. A call aborted before it is sent is charged nothing, and one aborted in flight fails and is charged its whole reservation.

A provider that streams stays streaming when bound. Its call reserves before the stream starts, and settles on the usage of the final `model.stream.completed` event. A stream that ends without that event, or throws, is charged its whole reservation. A reply the output cap cut short still ends with that event, so it is charged the usage the vendor reported, not the reservation: with a cap of 40 tokens on GPT-4.1, the call reserved 523 + 40 tokens and was charged 27 + 40, streaming or not.

<!-- fields: OmegaSpendBudgetLedgerOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `policy` | [`OmegaSpendBudgetPolicy`](#spendbudget) | Yes | — | — |
| `initialSpend` | `OmegaSpend` | No | — | — |
| `id` | `string` | No | — | — |
| `onReserve` | `(reservation: OmegaSpendReservation) => Promise<void> \| void` | No | — | Load-bearing durable reservation hook. It completes before the physical provider is invoked. |
| `onSettle` | `(settlement) => …` | No | — | Load-bearing durable settlement hook. It completes before a response/error is returned upstream. |

<!-- /fields -->

**`policy`** is an `OmegaSpendBudgetPolicy` in `block` mode, and its limits cover every call through the ledger's providers. The policy is checked when the ledger is created: `mode: "warn"`, a policy with no limit, a negative limit, a reserve below 1 and a price of 0 all throw there. A run whose provider is bound uses the ledger's policy instead of its own `block`-mode `spendBudget`, whether that budget is looser or stricter.

**`id`** names the ledger. It prefixes each reservation id (`<id>:attempt:<n>`), which the run's trace events carry. Omitted, a random `spend-ledger_<uuid>` id is generated. Reservation numbers restart at 1 for each ledger object, so put the period in the id when you keep reservations across processes.

**`initialSpend`** is the spend the ledger starts from, as `ledger.snapshot()` returns it: input, output and total tokens, and US dollars. A ledger lives in memory, so a budget that must survive a restart saves the snapshot and passes it back here. Omitted, the ledger starts at zero. A negative or non-number field throws.

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetLedgerOptions/carry-over.ts#L11-L50 -->
```ts
const policy = {
  maxRunUsd: 0.005, // (1)
  priceTable: { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
};
const agent = {
  name: "Support desk",
  instructions: "Answer in one sentence.",
  model: "openai:gpt-4o-mini"
};

async function ask(spentSoFar?: OmegaSpend) {
  const ledger = createSpendBudgetLedger({
    id: "support-desk-2026-09-25", // (2)
    policy,
    ...(spentSoFar !== undefined ? { initialSpend: spentSoFar } : {}) // (3)
  });
  let reservation = "";
  ledger.subscribe((event) => {
    if (event.kind === "reserved") {
      reservation = `${event.reservation.id}, cap ${event.reservation.maxOutputTokens}`;
    }
  });
  const model = createSpendBudgetedModelProvider(createProviderFromModel(agent.model), ledger);
  await runAgent(agent, "Does order A-1 ship today?", { providers: [model] });
  return { reservation, spent: ledger.snapshot() };
}

export async function main() {
  const morning = await ask();
  const saved = JSON.stringify(morning.spent); // (4)
  const afterRestart = await ask(JSON.parse(saved) as OmegaSpend);
  const forgotten = await ask();
  const lines = [
    `morning:       ${morning.reservation}; spent $${morning.spent.usd.toFixed(6)}`,
    `after restart: ${afterRestart.reservation}; spent $${afterRestart.spent.usd.toFixed(6)}`,
    `no carry-over: ${forgotten.reservation}; spent $${forgotten.spent.usd.toFixed(6)}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Half a cent for the whole day, not for one run.
2. The id prefixes every reservation.
3. The spend recorded before the restart.
4. Store the snapshot wherever you keep state between processes.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetLedgerOptions/output.ts carry-over -->
```text
morning:       support-desk-2026-09-25:attempt:1, cap 192; spent $0.000540
after restart: support-desk-2026-09-25:attempt:1, cap 165; spent $0.001080
no carry-over: support-desk-2026-09-25:attempt:1, cap 192; spent $0.000540
```

**`onReserve` and `onSettle`** are awaited hooks for durable accounting. `onReserve` runs after a call's worst case is reserved and before the call is sent; `onSettle` runs after the call ends, with its actual charge, before the answer is returned. Use them to write each reservation and charge to your own store.

A hook that throws fails the call. When `onReserve` throws, its reservation is removed, nothing is sent, and the run rejects with the hook's error. The ledger's `subscribe(observer)` method is the other way to watch it: observers see each reservation, settlement and refusal, and an observer that throws is ignored.

<!-- include: examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetLedgerOptions/hooks.ts#L11-L37 -->
```ts
export async function main(journalIsUp = true) {
  const journal: string[] = []; // (1)
  const ledger = createSpendBudgetLedger({
    id: "tenant-acme",
    policy: {
      maxRunUsd: 0.01,
      priceTable: { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } }
    },
    onReserve: async (reservation) => {
      if (!journalIsUp) throw new Error("spend journal unavailable"); // (2)
      journal.push(`reserve ${reservation.id} $${reservation.reservedSpend.usd.toFixed(6)}`);
    },
    onSettle: async ({ reservation, outcome, chargedSpend }) => { // (3)
      journal.push(`settle ${reservation.id} ${outcome} $${chargedSpend.usd.toFixed(6)}`);
    }
  });
  const openai = createProviderFromModel("openai:gpt-4o-mini");
  const model = createSpendBudgetedModelProvider(openai, ledger);
  const agent = { name: "Support desk", instructions: "Answer in one sentence.", model: model.id };
  try {
    await runAgent(agent, "Does order A-1 ship today?", { providers: [model] });
  } catch (error) {
    journal.push(`run failed: ${(error as Error).message}`);
  }
  for (const line of journal) console.log(line);
  return journal;
}
```

<!-- annotations -->
1. Stands in for a table in your database.
2. When the journal cannot record the reservation, the call must not go out.
3. The settlement carries the reservation, the outcome and the actual charge.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/OmegaSpendBudgetLedgerOptions/output.ts hooks -->
```text
reserve tenant-acme:attempt:1 $0.009995
settle tenant-acme:attempt:1 completed $0.000540
run failed: spend journal unavailable
```

The first two lines are one run; the third is the same run with the journal down, where OpenAI received no request.

<details><summary>Source</summary>

The options and the ledger (`packages/core/src/spend-budget.ts:708-746`). Validation (`packages/core/src/spend-budget.ts:1502-1532`). The reservation id and the hook order, including the rollback of a reservation whose hook throws (`packages/core/src/spend-budget.ts:895-920`, `packages/core/src/spend-budget.ts:926-989`). Observers are called and their errors dropped (`packages/core/src/spend-budget.ts:1032-1040`). A run uses the ledger its provider is bound to (`packages/core/src/runtime.ts:3973-3986`). Binding, the task signal and a call that is not sent (`packages/core/src/spend-budget.ts:1062-1111`, `packages/core/src/spend-budget.ts:1247-1277`). A streamed call (`packages/core/src/spend-budget.ts:1351-1399`). What a call that is not sent, fails or completes is charged (`packages/core/src/spend-budget.ts:936-949`).

</details>

### Route optimization

`createModelRouteOptimizationRecommendation(events, options)` reads the `model.responded` events of traced runs through a `modelRouter`, and recommends a provider order. It counts, per provider, how often it answered, and how often it answered after another route failed. The examples read this trace: OpenAI fails two of four support questions and Anthropic answers them.

<!-- include: examples/docs/production/cost-and-budgets/router-trace.ts#L3-L32 -->
```ts
import {
  InMemoryTraceSink,
  createProviderFromModel,
  modelRouter,
  runAgent,
  type TraceEvent
} from "@omega/core";

export async function main(): Promise<readonly TraceEvent[]> {
  const trace = new InMemoryTraceSink();
  const routes = () => [
    createProviderFromModel("openai:gpt-4o-mini"),
    createProviderFromModel("anthropic:claude-sonnet-4-6")
  ];
  const support = modelRouter({ id: "support-model", providers: routes() }); // (1)
  const billing = modelRouter({ id: "billing-model", providers: routes() });
  for (let run = 1; run <= 4; run += 1) {
    await runAgent(
      { name: "Support", instructions: "Answer briefly.", model: support.id },
      `Question ${run}: is the store open today?`,
      { providers: [support], trace } // (2)
    );
  }
  await runAgent(
    { name: "Billing", instructions: "Answer briefly.", model: billing.id },
    "Was I charged twice?",
    { providers: [billing], trace }
  );
  return trace.events;
}
```

<!-- annotations -->
1. Each router records which route answered, which it tried first, and each failure it fell back past.
2. One trace sink for all the runs.

<!-- fields: ModelRouteOptimizationOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `routerId` | `string` | No | — | The router to analyse. When absent, the router that appears most often in the trace. |
| `minCalls` | `number` | No | `3` | The fewest routed calls needed before anything is recommended. |
| `maxFallbackRate` | `number` | No | `0.2` | The share of calls that fell back to another route (0 to 1) above which a new provider order is recommended. |
| `learnedPolicyId` | `string` | No | — | The id of the recommended policy. When absent, `learned-<router id>-routing-policy`. |

<!-- /fields -->

- **`routerId`** picks the router to analyse. Omitted, it is the router that appears most often in the events; name it when one trace holds several routers.
- **`minCalls`** is the fewest routed calls that may produce a recommendation, 3 by default. With fewer, the action is `collect-more-evidence` and no order is proposed. Raise it for noisy traffic, so that one bad minute does not reorder your routes.
- **`maxFallbackRate`** is the share of calls that needed a fallback, from 0 to 1, and 0.2 by default. Above it, the recommendation is `promote-stable-provider`: the route that recovered the most fallbacks, or else answered most, goes first with priority 10. Otherwise, including when no route answered at all, the action is `keep-policy`, or `consolidate-policy` when the router's calls used more than one policy.
- **`learnedPolicyId`** is the id of the proposed policy, `learned-<router id>-routing-policy` by default. Records saved from the recommendation are versions of this id.

<!-- include: examples/docs/production/cost-and-budgets/options/ModelRouteOptimizationOptions/thresholds.ts#L9-L30 -->
```ts
export async function main() {
  const events = await routerTrace(); // (1)
  const cases: Record<string, ModelRouteOptimizationOptions> = {
    "defaults": {},
    "minCalls: 10": { minCalls: 10 }, // (2)
    "maxFallbackRate: 0.6": { maxFallbackRate: 0.6 }, // (3)
    "routerId: billing-model": { routerId: "billing-model" },
    "learnedPolicyId": { learnedPolicyId: "support-routing" }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const r = createModelRouteOptimizationRecommendation(events, options);
    const detail = r.action === "promote-stable-provider"
      ? `first ${r.routePriorities[0]?.providerId.split(":")[0]}, policy ${r.recommendedPolicy.id}`
      : r.action === "keep-policy"
        ? `fallback rate ${r.fallbackRate}`
        : `${r.routedCalls} routed call(s) on ${r.routerId}`;
    lines.push(`${label.padEnd(24)}${r.action.padEnd(25)}${detail}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. The five traced calls above.
2. Four routed calls are not enough evidence.
3. A 50 % fallback rate is within this threshold, so the order stays.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/ModelRouteOptimizationOptions/output.ts thresholds -->
```text
defaults                promote-stable-provider  first anthropic, policy learned-support-model-routing-policy
minCalls: 10            collect-more-evidence    4 routed call(s) on support-model
maxFallbackRate: 0.6    keep-policy              fallback rate 0.5
routerId: billing-model collect-more-evidence    1 routed call(s) on billing-model
learnedPolicyId         promote-stable-provider  first anthropic, policy support-routing
```

The recommendation reads fallbacks, not prices. Its `recommendedPolicy` carries fixed weights, and the runtime uses only its route priorities. To order routes by what they cost, give the router a cost policy such as `"prefer-low-cost"` ([`modelRouter`](../components/models-and-providers.md#modelrouter)).

### Route policy records

A route policy store keeps recommendations as versioned policy records. `InMemoryModelRoutePolicyStore` keeps them in memory, and `FileModelRoutePolicyStore` in one JSON file, which `omega model route-policy` uses. A runtime given the store as `routePolicyStore` sends an agent whose `model` is a router id to the top-priority registered provider of that router's promoted policy ([Runtime options](../components/runtime-and-context-options.md#model-routes-and-voice-input-routepolicystore-and-speechprovider)).

`store.save(input)` records a version:

<!-- fields: ModelRoutePolicyCreateInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `recommendation` | `ModelRouteOptimizationRecommendation` | Yes | — | The routing recommendation the policy records. |
| `policyId` | `string` | No | — | The policy id; a new version is recorded under it. When absent, the recommended policy's id. |
| `routerId` | `string` | No | — | The router the policy applies to. When absent, the recommendation's router. |
| `status` | `"candidate"` \| `"accepted"` \| `"promoted"` \| `"superseded"` \| `"retired"` | No | `"candidate"` | The record's status: `"candidate"`, `"accepted"`, `"promoted"`, `"superseded"` or `"retired"`. |
| `releaseId` | `string` | No | — | The release the policy belongs to. |
| `ownerId` | `string` | No | — | Who owns the policy. |
| `reviewerId` | `string` | No | — | Who reviewed the policy. |
| `reviewNotes` | `string` | No | — | The reviewer's notes. |
| `tags` | `string[]` | No | — | Tags recorded on the policy; `model-route-policy` is always added. |
| `metadata` | `JsonObject` | No | — | Free-form JSON recorded on the policy. |

<!-- /fields -->

- **`recommendation`** is required: the route priorities, weights and evidence the record keeps.
- **`policyId`** and **`routerId`** say which policy line the record belongs to. Omitted, they come from the recommendation. A policy is scoped by both, so the same policy id on another router starts its own versions at 1.
- **`status`** is `"candidate"` by default. The runtime applies only `"promoted"` records. Saving with `"accepted"`, `"promoted"` or `"retired"` stamps the review time.
- **`releaseId`**, **`ownerId`**, **`reviewerId`** and **`reviewNotes`** are recorded as given, for your review trail and for filtering.
- **`tags`** are recorded with `model-route-policy`, which every record carries. **`metadata`** is free-form JSON kept on the record.

Saving a recommendation whose route content and status match the latest version returns that version instead of a new one.

<!-- include: examples/docs/production/cost-and-budgets/options/ModelRoutePolicyCreateInput/save.ts#L9-L30 -->
```ts
export async function main() {
  const recommendation = createModelRouteOptimizationRecommendation(await routerTrace());
  const store = new InMemoryModelRoutePolicyStore();

  const plain = await store.save({ recommendation }); // (1)
  const again = await store.save({ recommendation }); // (2)
  const reviewed = await store.save({
    recommendation,
    policyId: "support-routing", // (3)
    status: "accepted",
    releaseId: "2026-09-25",
    ownerId: "platform-team",
    reviewerId: "on-call-lead",
    reviewNotes: "Anthropic answered every question OpenAI failed.",
    tags: ["support"],
    metadata: { window: "last 4 support questions" }
  });
  const eu = await store.save({
    recommendation,
    policyId: "support-routing",
    routerId: "support-eu" // (4)
  });
```

<!-- annotations -->
1. The defaults: a candidate under the recommendation's policy id.
2. Nothing changed, so no new version.
3. A reviewed record under your own policy id.
4. The same policy for another router is a separate line.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/ModelRouteOptimizationOptions/output.ts save -->
```text
learned-support-model-routing-policy v1 on support-model: candidate, tags model-route-policy
saved again: same record
support-routing v1 on support-model: accepted, tags support model-route-policy, reviewed
support-routing v1 on support-eu: candidate, tags model-route-policy
```

`store.review(id, input)` changes a record's status. `store.promote(id, input)` and `store.retire(id, input)` are the same call with the status set:

<!-- fields: ModelRoutePolicyReviewInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `status` | `"candidate"` \| `"accepted"` \| `"promoted"` \| `"superseded"` \| `"retired"` | Yes | — | The new status. Any status other than `"candidate"` records the review time. |
| `reviewerId` | `string` | No | — | Who reviewed the policy. When absent, the record's current reviewer is kept. |
| `reviewNotes` | `string` | No | — | The reviewer's notes. When absent, the record's current notes are kept. |
| `releaseId` | `string` | No | — | The release the policy belongs to. When absent, the record's current release is kept. |
| `metadata` | `JsonObject` | No | — | Free-form JSON merged into the record's metadata. |

<!-- /fields -->

- **`status`** is the new status. Promoting a version marks the version promoted before it, on the same policy and router, `superseded`, in the same write. Setting `"candidate"` clears the review time.
- **`reviewerId`**, **`reviewNotes`** and **`releaseId`** replace the record's values when given, and are kept when left out.
- **`metadata`** is merged into the record's metadata.

An unknown id throws `Model route policy not found: <id>`.

<!-- include: examples/docs/production/cost-and-budgets/options/ModelRoutePolicyReviewInput/review.ts#L9-L38 -->
```ts
export async function main() {
  const store = new InMemoryModelRoutePolicyStore();
  const monday = await routerTrace();
  const v1 = await store.save({
    recommendation: createModelRouteOptimizationRecommendation(monday)
  });
  await store.review(v1.id, {
    status: "accepted", // (1)
    reviewerId: "on-call-lead",
    reviewNotes: "Matches the outage log.",
    releaseId: "2026-09-25",
    metadata: { ticket: "outage-review" }
  });
  await store.promote(v1.id); // (2)

  const tuesday = [...monday, ...(await routerTrace())];
  const v2 = await store.save({
    recommendation: createModelRouteOptimizationRecommendation(tuesday)
  });
  const latest = await store.latest({ routerId: "support-model" }); // (3)
  await store.promote(v2.id, { reviewerId: "on-call-lead" }); // (4)

  const lines = [`after saving v2:    latest is v${latest?.version} (${latest?.status})`];
  for (const r of await store.list()) {
    const notes = r.reviewNotes ?? "none";
    lines.push(`v${r.version}: ${r.status}, reviewer ${r.reviewerId}, notes ${notes}`);
  }
  for (const line of lines) console.log(line);
  return { store, v1, v2 };
}
```

<!-- annotations -->
1. A person accepts version 1, with notes and the release it ships in.
2. Promoting it makes the runtime apply it.
3. A newer candidate becomes the latest record for the router.
4. Promoting version 2 supersedes version 1.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/ModelRouteOptimizationOptions/output.ts review -->
```text
after saving v2:    latest is v2 (candidate)
v2: promoted, reviewer on-call-lead, notes none
v1: superseded, reviewer on-call-lead, notes Matches the outage log.
```

`store.list(filter)` and `store.latest(filter)` find records:

<!-- fields: ModelRoutePolicyRecordFilter -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `policyId` | `string` | No | — | Only records of this policy id (or with this record id). |
| `routerId` | `string` | No | — | Only records for this router. |
| `status` | `"candidate"` \| `"accepted"` \| `"promoted"` \| `"superseded"` \| `"retired"` | No | — | Only records with this status. |
| `statuses` | `("candidate" \| "accepted" \| "promoted" \| "superseded" \| "retired")[]` | No | — | Only records with one of these statuses. |
| `releaseId` | `string` | No | — | Only records for this release. |
| `ownerId` | `string` | No | — | Only records with this owner. |
| `reviewerId` | `string` | No | — | Only records with this reviewer. |
| `tag` | `string` | No | — | Only records that carry this tag. |
| `tags` | `string[]` | No | — | Only records that carry every one of these tags. |
| `limit` | `number` | No | — | Keep only the first this many matching records (the newest). |

<!-- /fields -->

Every field you set must match, and results are newest first, by update time:

- **`policyId`** matches a policy id or a record id. A string in place of a filter is a policy id.
- **`routerId`**, **`status`**, **`releaseId`**, **`ownerId`** and **`reviewerId`** match exactly. **`statuses`** matches any status it lists.
- **`tag`** matches one tag, and **`tags`** requires every tag it lists.
- **`limit`** keeps the first that many. `latest(filter)` returns the first match.

<!-- include: examples/docs/production/cost-and-budgets/options/ModelRoutePolicyRecordFilter/filter.ts#L28-L42 -->
```ts
  const queries = {
    "all": undefined,
    '"learned-billing-model-routing-policy"': "learned-billing-model-routing-policy", // (1)
    "{ routerId: support-model }": { routerId: "support-model" },
    "{ status: promoted }": { status: "promoted" as const },
    "{ statuses: [candidate, accepted] }": {
      statuses: ["candidate" as const, "accepted" as const]
    },
    "{ releaseId: 2026-09-25 }": { releaseId: "2026-09-25" },
    "{ ownerId: billing-team }": { ownerId: "billing-team" },
    "{ reviewerId: on-call-lead }": { reviewerId: "on-call-lead" },
    "{ tag: weekly }": { tag: "weekly" },
    "{ tags: [weekly, support] }": { tags: ["weekly", "support"] },
    "{ tag: weekly, limit: 1 }": { tag: "weekly", limit: 1 } // (2)
  };
```

<!-- annotations -->
1. A string is a policy id.
2. Newest first, cut to one.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/options/ModelRouteOptimizationOptions/output.ts filter -->
```text
all                                      billing-model, support-model
"learned-billing-model-routing-policy"   billing-model
{ routerId: support-model }              support-model
{ status: promoted }                     support-model
{ statuses: [candidate, accepted] }      billing-model
{ releaseId: 2026-09-25 }                support-model
{ ownerId: billing-team }                billing-model
{ reviewerId: on-call-lead }             support-model
{ tag: weekly }                          billing-model, support-model
{ tags: [weekly, support] }              support-model
{ tag: weekly, limit: 1 }                billing-model
```

<details><summary>Source</summary>

The optimization options and the recommendation (`packages/core/src/optimization.ts:53-72`, `packages/core/src/optimization.ts:244-326`). The store inputs (`packages/core/src/model-route-policies.ts:23-64`, `packages/core/src/model-route-policies.ts:114-135`). Saving, duplicates and versions (`packages/core/src/model-route-policies.ts:517-571`); reviews (`packages/core/src/model-route-policies.ts:573-592`); supersession on promote (`packages/core/src/policy-promotion.ts:57-113`); filtering and order (`packages/core/src/model-route-policies.ts:1175-1206`). The runtime reads the newest promoted record for the router (`packages/core/src/runtime.ts:2485-2517`).

</details>

## What a run reports

`RunOutput.usage` sums reported input, output, reasoning and total tokens. Without a report, `usage` is absent. A `block` budget or bound ledger adds `costUsd` at your prices.

Older servers omit `byModel`; read `totals.byModel ?? []` from `GET /studio/v1/runs/{runId}/totals`.

| Row field | How the rows add up to the run |
| --- | --- |
| `model` | One row per model, in order of first use. No model calls gives an empty array. |
| `calls` | Sums to `modelCalls`. |
| `tokens` | Each token count sums to the corresponding run count. |
| `cost` | Priced amounts sum exactly in whole picodollars; a model with no priced calls has `usd: null`. Below $8,192 the binary64 `usd` is the nearest value to that sum (`Math.round(usd * 1e12)` recovers it below $4,096); above, within one part in 2^52. Check `unpriced` for calls missing a price or usage report. |

For one call at a time under a `block`-mode `spendBudget`, read the trace: `model.spend_budget.reserved` carries each call's cap and reservation, and `model.spend_budget.settled` its charged usage and `costUsd`. A bound ledger with no `spendBudget` on the run writes no trace events; watch it with `ledger.subscribe`. [Read token usage](../how-to/agents/read-token-usage.md) adds usage up across runs.

`runJson` may create separate [repair runs](../components/structured-output.md#repair-turns). `result.run.usage` covers only the passing run; `result.usage` includes rejected runs too, as does `OmegaStructuredOutputError.usage`. Report that total. Since `spendBudget` resets per run, bind the provider to a ledger to cap them together.

The fields of a usage report are on [Model provider options](../components/models-and-providers-options.md#modelresponse). A vendor's reasoning tokens count as output for spend. When a vendor reports only a total, the budget charges it as the dearer kind of token. When it reports nothing, the budget charges the reservation.

<details><summary>Source</summary>

The run's usage (`packages/core/src/runtime.ts:4068-4090`, `packages/core/src/runtime.ts:9887`). The spend events, recorded only under a `block`-mode budget (`packages/core/src/runtime.ts:1988-1998`, `packages/core/src/runtime.ts:4029-4061`). A settled response carries its charge as `costUsd` (`packages/core/src/spend-budget.ts:1417-1431`). Settlement of partial or missing usage (`packages/core/src/spend-usage.ts:26-89`, `packages/core/src/spend-budget.ts:936-949`). `runJson`'s runs and their summed usage (`packages/core/src/framework.ts:7832-7867`, `packages/core/src/structured-output-repair.ts:124-133`). The `byModel` rows and their whole-picodollar sums (`packages/studio/src/summary/run-totals.ts:56-96`, `packages/studio/src/summary/run-totals.ts:146-152`, `packages/studio/src/summary/run-totals.ts:195`, `packages/studio-protocol/src/prices.ts:109-112`, `packages/studio-protocol/src/run-totals.ts:110-113`).

</details>

## Share one budget across runs

A `spendBudget` resets for each run. For a daily budget, a per-customer budget, or one cap over an agent and its helpers, bind the provider to a ledger and give every run that provider. The support desk below has half a cent for the day:

<!-- include: examples/docs/production/cost-and-budgets/shared-ledger.ts#L22-L54 -->
```ts
export async function main(questions: readonly string[] = QUESTIONS) {
  const ledger = createSpendBudgetLedger({
    id: "support-desk-2026-09-25", // (1)
    policy: { maxRunUsd: 0.0025, priceTable: { "openai:gpt-4o-mini": PRICE } } // (2)
  });
  const model = createSpendBudgetedModelProvider(
    createProviderFromModel("openai:gpt-4o-mini"),
    ledger // (3)
  );
  const agent = { name: "Support desk", instructions: "Answer in one sentence.", model: model.id };

  let reserved = "";
  ledger.subscribe((event) => {
    if (event.kind !== "reserved") return;
    const { maxOutputTokens, reservedSpend } = event.reservation; // (4)
    reserved = `reserved $${usd(reservedSpend.usd)} (cap ${maxOutputTokens})`;
  });
  const rows: string[] = [];
  for (const [index, question] of questions.entries()) {
    const run = `run ${index + 1}`;
    try {
      const result = await runAgent(agent, question, { providers: [model] });
      const left = usd(0.0025 - ledger.snapshot().usd);
      rows.push(`${run}  ${reserved}  charged $${usd(result.usage?.costUsd)}  left $${left}`);
    } catch (error) {
      if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
      const needed = usd(error.projected - ledger.snapshot().usd); // (5)
      rows.push(`${run}  refused (${error.dimension}): needs at least $${needed}`);
    }
  }
  for (const row of rows) console.log(row);
  return { rows, spent: ledger.snapshot() };
}
```

<!-- annotations -->
1. Name the ledger after what it budgets.
2. The same policy as `spendBudget`, applied across every call through the ledger.
3. Every run given this provider shares the ledger.
4. Each reservation carries the call's cap and its worst-case cost.
5. `projected` is the spend so far plus the refused call's smallest worst case.

What happens as the budget runs out, printed by CI:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/cost-and-budgets/shared-ledger-output.ts -->
```text
run 1  reserved $0.002495 (cap 67)  charged $0.000540  left $0.001960
run 2  reserved $0.001955 (cap 40)  charged $0.000540  left $0.001420
run 3  reserved $0.001415 (cap 13)  charged $0.000540  left $0.000880
run 4  refused (usd): needs at least $0.001175
```

Each run reserves its worst case against the remaining shared budget. Run 4 is refused before sending, although recorded usage would cost $0.00054. Size the budget for its final call's worst case, not the invoice.

To also cap each run, set a `block`-mode `spendBudget` on the runtime next to the bound provider. Every run then gets a fresh per-run ledger with that policy when the policy:

- sets a limit the bound ledger lacks or sets lower,
- sets a different `reserveOutputTokens`, or
- has its own `priceTable`.

Without its own price table, the per-run ledger uses the bound ledger's. Calls must fit both; per-run refusals trace `model.spend_budget.blocked` with `ledger: "run"`. An equally or less restrictive run budget adds nothing: the bound ledger already counts every call. [Cookbook 09](../../../examples/cookbook/09-budget-capped-agent/README.md) tests shared budgeting against a local endpoint.

## Budgets and helpers that call models

`block` budgets must see every model call. Before calling, runs refuse `dualProcess`, and refuse `contextManager`, `toolForgeEngine`, `foraging` or `adversarialVerify` unless the agent's provider has a bound ledger. Bind agent and helper providers to the same ledger. [Runtime options](../components/runtime-and-context-options.md#spend-spendbudget) demonstrates refusals. Tools declaring model calls must also bind to that ledger.

A provider you wrap keeps working under a budget only when the wrapper carries the inner provider's spend binding; [Middleware and wrappers](../components/middleware-and-wrappers.md) shows how.

<details><summary>Source</summary>

The nested-model tool ledger check, the other-ledger refusal and the calls to `admitHardSpendProvider` (`packages/core/src/runtime.ts:3972-4015`).

</details>

## Routers under a budget

`modelRouter` prices, caps and refuses each route separately: every paid route needs a price entry. Budget refusals end the call without fallback; cheaper fallback cannot change the budget. Prefer cheaper routes through a cost policy ([`modelRouter`](../components/models-and-providers.md#modelrouter)).

`omega model route-optimize --trace-file <file>` writes [route recommendations](#route-optimization). `omega model route-policy apply|list|get` manage `.omega/model-route-policies.json`. `accept`, `promote`, `retire` and `review --status` set status; `rollback-rehearse`/`rollback` restore earlier versions. `compare-production` and `drift-worker` compare promoted policies with later traces; `drift-worker-runs` lists runs.

`omega run` reads promoted policies from `.omega/model-route-policies.json`, if present, or `--model-route-policy-store <file>`. Matching router models use the policy's highest-priority registered provider, identified on stderr. `--no-route-policy` preserves the specified model. Only `--backend` supplies two choices: echo and that backend. Chat and workers ignore policies; code callers pass `routePolicyStore` to `createOmega`.

<details><summary>Source</summary>

Per-route budgeting and the error a router does not fall back past (`packages/core/src/spend-budget.ts:1074-1081`, `packages/core/src/framework.ts:4945-4966`). The CLI's route commands and their default store (`packages/cli/src/model-command.ts:240-275`, `packages/cli/src/model-command.ts:1050-1087`, `packages/cli/src/model-command.ts:1614-1616`). `omega run`'s store, opt-out and stderr line (`packages/cli/src/run-route-policy.ts:31-65`, `packages/cli/src/cli-main.ts:1525-1544`).

</details>

## Costs in the terminal chat

`/cost`, `/tokens`, the per-turn cost card, the budget sentinel and `--max-budget-usd` count each request a provider reported usage for, once: the lead's own, and these:

- a society's calls, for a task-tree society or elastic node and for a `/route society` or `/society-mode` turn in the full-screen interface: the roster and task planners, each member (text-only or with tools), each peer reply, and the synthesizer or joiner;
- the task-tree planner and direct nodes of `run_task_tree`;
- each model response of a background or task-tree lane, a retried or cancelled run included;
- `delegate_to_society`, `plan_task_tree` and `wide_research`;
- the check after a file edit, `/btw`, `/plan`, `/compact` and agents started by a slash command.

Stopped, failed and resent requests count what was reported: Anthropic reports the prompt first, others at the end.

In the full-screen interface, a society turn's recap and `/society-mode last` list the tokens per member.

`omega chat --cost-budget-usd <n>` and `--token-budget <n>` set the session budgets. The chat warns near and past them, but does not stop the lead's turn, a lane, `delegate_to_society`, `plan_task_tree` or `wide_research`.

Checks precede members and synthesis/join; fixed societies also check before roster calls, preventing any model call when already over budget. Accounting follows the sentinel's billed tokens, including thinking, and prices. Line-mode `/new` resets `/cost`, not this check.

Past budget, running members finish, but no new member, synthesis or join starts. Answers retain finished work and name `session token budget` or `session cost budget`; line mode counts stopped societies. Full-screen society turns ship partial work without another model call; task-tree leads still answer. Line-mode lead calls count after their turn.


How the chat prices a turn depends first on how the route it ran on is billed:

- **A subscription login is billed by your plan.** A turn on a ChatGPT account login (`--backend openai`, or its alias `codex`) has no USD figure, even when the vendor lists a price for its model. `/cost` labels it `billed by your plan, not per token`. The route is recognised by its endpoint, so this holds for every model it runs. OpenAI with an API key, and Anthropic with the API key `omega login claude` stores, are billed per token, as below.
- **The gateway bills each call itself.** A `--backend gateway` turn costs what the gateway reported for its calls, in US dollars, summed over the turn. A streamed reply, as the chat's calls are, reports it in its final chunk as `agentcc_metadata.cost`; a reply that is not streamed, in its `x-agentcc-cost` header. If any call of the turn came back without a cost, the turn has no USD figure, labelled `the gateway reported no cost for this call`. A gateway turn is not priced from its model's name, because the gateway bills from its own price table.
- **Every other route is billed per token**, at a vendor list price from [Vendor list prices](../integrations/models/index.md#vendor-list-prices): Gemini 3.5 Flash on Vertex AI and on OpenRouter, and the Claude, GPT and Gemini API models listed there. Which row a turn takes depends on the route:
  - A `vendor:model` provider id, such as the Vertex AI house route's, takes its own row. A regional Vertex AI id gets the regional rate.
  - A `--backend <vendor>` or `--model <provider>/<model>` route takes that vendor's row for the model, not another vendor's. So `gemini-3.5-flash` on the Gemini API has no USD figure, though Vertex AI lists the model, and neither has a model on a vendor the table does not list, such as Apertis or AI/ML API.
  - A route that names no vendor takes the one row whose model its provider id, or else `--model`, names, whichever vendor that row is for. Such routes are a custom endpoint from your config and a provider an embedding program passes in.
  - A turn whose model has no row has no USD figure, labelled `price unknown for this model`.

OpenAI charges by the call's service tier and prompt length, so the chat prices each of its calls on its own:

- **Priority tier.** A call that OpenAI's answer says ran on the priority tier (also called Fast) counts at the model's Fast price. `omega chat` asks for that tier by default with an OpenAI API key; when the answer names `default`, `flex`, `scale` or `auto`, the call counts at the standard price. A tier name Omega does not know counts at the Fast price. An answer that names no tier, or a call that failed after it reported usage, counts at the tier the request asked for. A model with no Fast price on OpenAI's page counts at twice its standard price. `/fast off` asks for the standard tier.
- **Long prompts.** A call with more than 272,000 input tokens, cached ones included, counts at the long-prompt price of the GPT-6 models and `gpt-5.4`, on OpenAI and on OpenRouter.

`/cost`, `--cost-budget-usd`, `--max-budget-usd` and the cost budget of `omega society run` all count this way, though `omega society run` counts only calls that were answered. Two estimates still use the standard price: the cost shown for an attachment before you send it, and what the chat sets aside for a side call until its usage arrives. A `spendBudget` in your own code uses one price per model.

Gateway stream headers precede cost calculation. Chat requests `x-agentcc-include-metadata: 1` on every gateway call, receiving cost in the final chunk. That cost wins over any `x-agentcc-cost` header, counted once. Gateway-cached replies report no cost.

Final-chunk 0 means unpriced, not $0.00: the gateway uses it for unpriced and free models without distinguishing them. Missing `agentcc_metadata` likewise means unpriced. Nonstreamed headers exist only for priced calls, so `0.000000` there means $0.00.

Reported cached input uses its own rate and the vendor's counting method ([Read token usage](../how-to/agents/read-token-usage.md)). Chat Completions, Responses and Vertex AI Gemini include it within the prompt, which caps it. Anthropic reports it beside the input, so it is added. A reply that reports none is charged at the input rate.

`/cost` adds up the turns, and the dollars are those of the priced turns only. `/cost --json` gives them as `usd`, to four decimal places. When some turns had no USD figure, it adds their number as `unpricedTurns` and why as `reason`, each reason once, separated by `; `.

The `/cost` text line gives the dollars to four decimal places below $1 and to cents from $1, then `(N turns unpriced)` when some turns had none (`(1 turn unpriced)` for one). A session with no priced turn shows the reason in place of the dollars. After `/model` moved to a model with no list price, for example:

```text
  session: 200000 tok in · 4000 out · ~$0.2925 (1 turn unpriced)
```

For a session with no priced turn, the `/status`, `/usage` and `/health` cost lines name the reason too.

A USD budget cannot count a turn that has no USD figure, so the chat says so. The first time a turn under `--cost-budget-usd` has none, the sentinel adds this line to its card, once for each reason, in line mode and in the TUI:

```text
  --cost-budget-usd cannot count dollars for this route (billed by your plan, not per token); only the token budget can warn on it (--token-budget).
```

While a turn has no USD figure, the sentinel's status line shows tokens and no dollars.

<details><summary>Source</summary>

The flags (`packages/cli/src/chat/help-text.ts:72-73`). The session budget check (`packages/cli/src/chat-sentinel.ts:156-166`), and its notice for a turn a USD budget cannot count (`packages/cli/src/chat-sentinel.ts:77-85`). How a turn is priced by its route's billing (`packages/cli/src/chat/turn-cost.ts:232-296`). The ChatGPT account route by its endpoint, and a route built for a subscription login (`packages/cli/src/providers/resolve-selection.ts:606-639`, `packages/cli/src/providers/resolve-selection.ts:555-556`). The gateway's cost, from a stream's final chunk or a reply's header, summed per run (`packages/cli/src/chat/gateway-billed-cost.ts:1-42`, `packages/cli/src/chat/gateway-billed-cost.ts:61-89`, `packages/cli/src/chat/gateway-billed-cost.ts:117-197`, `packages/cli/src/chat/gateway-billed-cost.ts:203-217`, `packages/cli/src/chat/omega-runtime.ts:775`). The list prices, `OMEGA_MODEL_LIST_PRICES`, and how a per-token turn is priced with `accrueSpend`, by its provider id and the route it declares (`packages/core/src/model-list-prices.ts:112-277`, `packages/cli/src/chat/turn-cost.ts:154-220`, `packages/cli/src/chat/reasoning-effort-provider.ts:88-99`). The cached part of a Chat Completions or Responses prompt, a subset capped at the prompt count, and Anthropic's separate counts, added to it (`packages/core/src/models.ts:8827-8842`). The session total and its unpriced turns (`packages/cli/src/chat/turn-cost.ts:382-454`). The `/cost` record and line (`packages/cli/src/chat/cost-surface.ts:59-125`). The Future AGI Gateway sets `x-agentcc-cost` on non-streamed replies: the reply's headers carry the amount its cost plugin computed, as `%.6f` dollars, and a streamed reply's headers are written before the body. A stream's final chunk carries `agentcc_metadata` with `cost` and `latency_ms` when the request sends `x-agentcc-include-metadata` as `1` or `true`, and its `cost` is 0 when the plugin set none.
The rate of one OpenAI call, by its tier and prompt length: `packages/core/src/model-list-prices.ts:330-404`. How calls are counted (`packages/cli/src/chat/model-call-meter.ts:74-191`). The session accumulator and the budget a society checks, read from the sentinel's totals (`packages/cli/src/chat/turn-cost.ts:594-612`, `packages/cli/src/chat/turn-cost.ts:711-826`). A society turn's ledger, its attribution and the member check (`packages/cli/src/society/society-usage-ledger.ts:115-125`, `packages/cli/src/society/society-usage-ledger.ts:159-169`), wired into the static and elastic turns (`packages/cli/src/society/society-turn.ts:375-384`, `packages/cli/src/society/elastic-turn.ts:379-384`), checked again before the synthesis or join call (`packages/cli/src/society/society-turn.ts:501-508`, `packages/cli/src/society/elastic-turn.ts:517-522`), and before a static society's roster call (`packages/cli/src/society/society-turn.ts:457`). The full-screen interface ships a society the budget stopped as a partial (`packages/cli/src/chat/tui/live-controller.ts:10507-10517`). The task-tree planner and direct nodes (`packages/cli/src/chat/chat-autonomy-tools.ts:162-164`), the lanes (`packages/cli/src/chat/background-runtime.ts:1054-1066`), and the tool-capable members (`packages/cli/src/society/tool-member-runner.ts:399-403`, `packages/cli/src/society/tool-member-runner.ts:477-481`).

</details>

## How it behaves under failure

Every refusal is an `OmegaSpendBudgetExceededError` thrown out of `runAgent` or `app.run`, with `dimension` (`usd`, `tokens` or `capability`), `limit` and `projected`. A `capability` refusal has `limit` and `projected` of 0, and its message names what is missing.

| What happened | What you get |
| --- | --- |
| The next call's worst case passes a limit | `OmegaSpendBudgetExceededError`, `dimension: "usd"` or `"tokens"`. The call is not sent |
| A paid model has no price entry, under a USD limit | `dimension: "usd"`, before the first call, naming the missing `priceTable` entry |
| A paid model has no price entry, under a token limit only | `dimension: "capability"`, before the first call |
| A provider does not honour an output cap or declares no input bound | `dimension: "capability"`, before the call. The built-in providers declare both unless a Responses endpoint sets `honorsMaxOutputTokens: false`; a provider you write must declare them ([Model provider options](../components/models-and-providers-options.md#modelprovider)) |
| The vendor reports more output than the cap it accepted, or the settled total passes a limit | `OmegaSpendBudgetExceededError` after the call, before its answer is accepted |
| A `block` budget with `dualProcess`, or an unbound provider with a model-calling helper | `OmegaSpendBudgetExceededError` before the first call |
| An invalid policy or starting spend | `TypeError` or `RangeError` when the ledger is created |
| An `onReserve` or `onSettle` hook throws | The hook's error; after `onReserve` nothing is sent |
| The vendor refused the call before doing any work: a `429` that is not a spent quota, `408`, `409`, `502`, `503`, `504` or `529`, before a stream sent anything | The reservation is released and nothing is charged. A `vendor:model` provider then sends the call again (its default `retry`), under a new reservation |
| Any other failure after the call was sent: a `500`, a network failure, a stream that fails after it started | The reservation is charged in full, and the error propagates |
| A bound stream ends without a completed response | The reservation is charged in full, and the call throws: `ended without a completed usage response` |

A budget refusal is not retried: it stays refused. A failed call is charged its whole reservation, because the vendor may still bill it; a call the vendor refused is not, because the vendor did no work, so retried `429`s do not use up the budget.

<details><summary>Source</summary>

The error class (`packages/core/src/spend-budget.ts:1601-1619`). Capability and limit refusals (`packages/core/src/spend-budget.ts:884-967`). Settlement refusals (`packages/core/src/spend-budget.ts:584-629`, `packages/core/src/spend-budget.ts:976-986`). A failed call is settled at its reservation, and a call the vendor refused releases it (`packages/core/src/spend-budget.ts:936-949`, `packages/core/src/spend-budget.ts:1266-1276`, `packages/core/src/spend-budget.ts:1343-1349`), and so is a stream with no completed response (`packages/core/src/spend-budget.ts:1383-1387`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Omega's built-in prices cover only Vertex AI Gemini 3.5 Flash and, on its global route, GLM-5 on Vertex AI model-as-a-service.
>
>   A budget on any other model needs your own `priceTable`, and the numbers in it are yours to keep current.
>
>   See [Model prices](../reference/model-prices.md).
>
> - Cached prompt tokens (Anthropic prompt caching, the `cached_tokens` an OpenAI-compatible route reports, Vertex AI Gemini's cache) count as input and are priced at the input rate unless the price sets `cacheReadPerMillionUsd` and `cacheWritePerMillionUsd`.
>
>   At most the prompt's own token count is priced at a cache rate, so a report claiming more cached tokens than prompt tokens cannot price a call below zero.
>
> - Anthropic's and OpenAI's own APIs carry cost-bearing defaults.
>
>   Anthropic cache markers carry a one-hour `ttl` (a write costs twice the input rate; `promptCacheTtl: false` turns it off), the default `contextManagement` adds a compaction pass past 150,000 input tokens that reads the prompt again and writes a summary (`contextManagement: false` turns it off), and `serverTools` adds web search at $10 per 1,000 searches (`serverTools: {}` turns it off). OpenAI's Responses route sends `serviceTier: "priority"`, billed at OpenAI's priority rate (`serviceTier: false` turns it off).
>
>   A `block` budget prices the one-hour write and the compaction pass, and leaves the default server tools and the default service tier off, because it cannot price a search fee or the priority rate.
>
> - A ledger lives in memory.
>
>   A budget that must survive a restart needs `initialSpend` and your own store, and two processes sharing a budget need a store of their own; the ledger does not coordinate them.
>
> - Route optimization reads fallback counts only, not prices.
>
>   It counts each fallback failure under the longest route id of that call that the failure starts with, so a `vendor:model` route's failures stay on that route.
>
>   A failure that names no route of the call is counted under the text before its first colon.
>
> - Of the CLI's runs, only `omega run` applies promoted route policies; `omega chat` and `omega worker` do not.
>
>   See [Known issues](../help/known-issues.md#omega-chat-and-omega-worker-do-not-apply-promoted-route-policies).
>
> - Past the chat's budgets no further member of a society route or task-tree team starts (a running member finishes), but the budgets do not stop a session or the lead's turn.
>
> - Its USD figures are vendor list prices, so a negotiated discount or a free tier does not show; on `--backend gateway` they are what the gateway reported, and a subscription login has none.
>
> - Under a `block` budget, the OpenAI provider counts each image as a conservative upper bound on its tokens, up to 73,800 when it cannot read the image's size.
>
>   Anthropic's provider refuses a PDF given by URL, counts an inline PDF as 10,784 tokens per page, and counts an image given by URL as 4,784 tokens.
>
<details><summary>Source</summary>

The built-in prices, derived from the chat’s list prices (`packages/core/src/spend-budget.ts:107-138`), and the list prices, the one table (`packages/core/src/model-list-prices.ts:112-277`). The ledger keeps its spend in the object (`packages/core/src/spend-budget.ts:726-751`). A run uses its provider's ledger and, when its own `spendBudget` is stricter, adds a per-run ledger around the bound provider (`packages/core/src/runtime.ts:4024-4038`, `packages/core/src/runtime-spend-run-cap.ts:16-35`, `packages/core/src/spend-budget.ts:1113-1158`). Failures are counted under the longest route id they start with (`packages/core/src/optimization.ts:463-468`). The runtime reads the newest promoted record for the router, so a newer candidate does not hide it and a retired one stops applying (`packages/core/src/runtime.ts:2537-2569`, `packages/core/src/model-route-policies.ts:1159-1165`). The OpenAI provider's image bound (`packages/core/src/models.ts:2470-2512`). Cached tokens at their own rates (`packages/core/src/spend-budget.ts:46-105`).

</details>

## Related

<!-- cards -->
- [Cap spend](../how-to/models/cap-spend.md): put a dollar or token cap on a run.
- [Read token usage](../how-to/agents/read-token-usage.md): read `usage` and add it up across runs.
- [Cookbook 09](../../../examples/cookbook/09-budget-capped-agent/README.md): a budget-capped research agent and a shared ledger.
- [Model prices](../reference/model-prices.md): the built-in price table.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Models and providers](../components/models-and-providers.md): routers, retries and your own providers.
- [Observability](observability.md): trace files and exporters for the spend events.
- [Self-improvement](self-improvement.md): route policies and other changes gated on evidence.
<!-- /cards -->
