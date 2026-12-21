# @omega/agent-harness

The legacy benchmark runner is `createHarnessAgent(...)`; it defaults to `fullProfile()`.
The `agent-harness run` and `agent-harness bench run` CLI commands use that same default:
10,000 tool-capable turns, then a final answer-only turn. `society` and `full` ablations inherit
10,000; `lean` defaults to 1,000. Set `--max-turns` on `run`, `AgentTaskInput.maxTurns`, or a profile's
`maxTurns` to override the cap. For a bounded task, a reply cut off by the provider's output limit counts as a turn, not a complete answer. The runner asks again without executing cut tool calls. Tools stay available on ordinary retries but not during answer-only finalization. Repeated cuts at the turn limit return `budget_exhausted`; an empty provider block returns `failed`, even on the last turn. The uncapped alpha-parity profile does not opt in unless the task supplies a bounded turn limit. If an uncapped run returns a draft marked `outputTruncation`, the task fails without publishing the draft as its answer.

`fullProfile()` has no default spend or time ceiling; set `governance.spendBudget` in the API
(`maxRunTokens` or `maxRunUsd`) to cap model-provider usage. It does not meter charges from tools
or external services. API callers can pass `AgentTaskInput.signal` for cancellation or a deadline;
the direct `agent-harness run` CLI has neither a timeout flag nor a spend flag.
`bench run` passes a live signal when it invokes the agent and aborts it after 300,000 ms by default.
The task's `timeoutMs` takes precedence over `--timeout` (`BenchRunConfig.timeoutMs`), then the default.
The runner waits for the agent to return; preparation and scoring are outside the timer, so this is not a hard limit on end-to-end attempt time.
This is separate from the Omega Agents application API, `createOmegaAgent(...)` from
`@omega/agent-harness/agents` (see [Omega Agents application API](#omega-agents-application-api)).

`fullProfile()` uses a fresh in-memory memory store for each task (`memory: {}`) and has teams off
(`society: false`). To select file-backed memory, pass a profile such as
`fullProfile({ memory: { persistDir: "/path/to/memory" } })` to `createHarnessAgent({ profile })`.
This uses `FileMemoryStore` at `<persistDir>/memory.json`; selecting a directory is not
a durability or crash-safety guarantee. For teams, pass `societyProfile()` as the profile;
its default memory is still fresh per task unless `memory.persistDir` is also set.

The legacy runner's default `fullProfile()` uses `governance.approval: "auto-approve"`, which
selects full access and disables the built-in shell, file-write, file-delete, edit and network
tools' approval checks. Caller-injected tools retain their own approval policies. Ordinary tool
events are still traced, but those ungated calls emit no `tool.approval.requested` or
`tool.approval.resolved` events. This full-access posture creates no approval-decision ledger.

It has two jobs:

1. **A shared agent layer.** `createHarnessRuntimeComposition(...)` builds the profile, completion
   contract, components, resolved runtime manifest and composition record that the terminal chat,
   the managed agent runtime (part of the hosted Future AGI product) and the benchmark runner all use. Each host
   keeps its own transport, sandbox, memory, approvals, tracing and lifecycle.
   `createHarnessAgent(...)` is the complete one-shot runner built on the same composition. See
   [adoption](docs/ADOPTION.md) for both.
2. **A benchmark and improvement loop.** The benchmark runner runs the agent against a range of
   benchmarks, scores the runs with the `@omega/bench` scorecards (pass^k with Wilson confidence
   intervals, cost per task, regressions), and sorts every failure into a category with the
   components most likely to blame. The result is a ranked list of components to improve.

## Quick start

Published on npm under Apache-2.0 as `@future-agi/omega-agent-harness` (`npm install @future-agi/omega-agent-harness`).
In a source checkout, build the repository (`pnpm install && pnpm build`) and run `node dist/cli.js` from this package's directory.

The default model is `vertex:gemini-3.5-flash`. Without `--model`, a run calls Vertex AI with the
service account named by `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` or `GOOGLE_APPLICATION_CREDENTIALS`
and bills that Google Cloud project. Pass `--model echo` to stay offline.
[Cookbook 60](../../examples/cookbook/60-bench-your-agent/README.md) runs the smoke benchmark
without an API key.

```bash
# One task, with the default model:
agent-harness run "Summarize the newest file in ./reports"

# Check the whole pipeline offline (no keys, no Docker):
agent-harness bench run smoke --model echo --trials 2

# Real benchmarks:
agent-harness bench list
agent-harness bench run tb2 --tasks chess-best-move --timeout 900000
agent-harness bench run coding-local --trials 3
agent-harness bench run toolcall

# Score an existing run directory again (attempts.jsonl and run.json):
agent-harness bench report <outDir>
```

Every benchmark run writes `run.json`, `attempts.jsonl`, a trace per attempt in `traces/*.jsonl`,
`scorecard.json`, `failure-patterns.json` and a readable `report.md`.

## Independent critic

`critic(task: CriticTask, changeSet: CriticChangeSet, options: CriticOptions): Promise<CriticVerdict>` is exported from `@omega/agent-harness/agent`. Pass a goal, workdir, optional abort signal and optional absolute deadline (`{ atMs }`). Supply a trusted `{ diff, changedFiles }` or use `criticChanges(before, after)` with snapshots from `captureCriticSnapshot(workdir)`. Input strings provided by the caller are prompt data, not a filesystem access check. The standalone result carries `status`, `pass`, `failures` (claim, exact command and evidence), `executionMode`, an optional skip reason and separate `usage` (turns, tokens, milliseconds).

```ts
const verdict = await critic({ goal, workdir, signal }, changes, {
  budgetMs: 60_000, maxTokens: 20_000, maxTurns: 8,
  createCriticAgent: ({ sandboxFor, traceSinks, maxTokens, maxTurns }) =>
    createHarnessAgent({ provider: reviewerProvider, sandboxFor, traceSinks,
      profile: criticProfile(leanProfile, { maxTokens, maxTurns }) }),
});
```

The factory is trusted host code. Use a separate provider, wire the supplied sandbox and trace sinks, and retain the critic profile's hard spend limit. Defaults are 180 seconds, 150,000 tokens and 16 turns. The shell is cut off at the pass deadline; cancellation permits a short drain for usage and cleanup. File and command tools share one copy per pass.

- **`isolated`**: a Linux user/mount/PID namespace runs checks from a writable copy, with a clean environment, private network and read-only system runtime. The setup tries `bwrap`, then `unshare`; it requires a trusted system Python 3, libseccomp and permission to create the namespaces and mounts. Grader paths (`/tests`, `/solution`, `/logs/verifier`, `TEST_DIR`, plus `graderPaths`) are excluded from the copy and masked. The copy skips `.git` and `.omega`. Unsupported entries such as symlinks, hard links, nested mounts, or projects over the copy limits (32 MiB, 16,000 entries, depth 48) prevent isolated execution. A build requiring other host directories or a network download may not work in this environment.
- **`readonly-fallback`**: unavailable isolation, an ineligible copy, or `execution: "readonly"` selects bounded change-view probes. These tools do not start project processes. The fallback skips review when grader material is mounted at a configured path. Record `executionMode` when comparing results.

Only `status: "pass"` has `pass: true`; a swarm should not promote a skipped or inconclusive attempt. `withCriticReview` uses the same review pass but requests a Harbor revision only for `fail`, leaving the initial answer in place for skips and inconclusive reviews. Neither policy is a benchmark grade.

## Using any model

The harness is not tied to one vendor. `--model` (and `createHarnessAgent({ model })`) accepts:

- `"echo"`: offline and deterministic, with no keys. Use it for pipeline checks and unit tests.
- `"vertex:<model>"`: the default, through a Vertex AI service account.
- `"<vendor>:<model>"` for any of `openai`, `anthropic` (or `claude`), `google` (or `gemini`),
  `groq`, `openrouter`, `xai` (or `grok`), `deepseek`, `mistral` and `azure`. The API key comes from
  that vendor's environment variable, or pass one with `--api-key`. `azure:<deployment>` also needs
  `AZURE_OPENAI_ENDPOINT`, the URL of your Azure OpenAI resource.

See which vendors are ready to use now:

```bash
agent-harness models
```

```
vendor      example                                       env var                  status
echo        echo                                          (none)                   ✓ ready
vertex      vertex:gemini-3.5-flash                       OMEGA_VERTEX_CREDS / …   ✓ ready
openai      openai:gpt-4o-mini                             OPENAI_API_KEY           ✗ not ready
anthropic   anthropic:claude-sonnet-4-6                    ANTHROPIC_API_KEY        ✗ not ready
...
```

Then point `--model` at a ready vendor:

```bash
export ANTHROPIC_API_KEY=sk-...
agent-harness run "..." --model anthropic:claude-sonnet-4-6
agent-harness bench run smoke --model openai:gpt-4o-mini --api-key sk-...
```

A model whose credential cannot be found fails before the run starts, with a message that names the
environment variable to set. Comparing models (does a component help one model as much as another?)
is therefore a one-flag change.

## Calling a remote A2A agent

`createRemoteA2aTool` from `@omega/agent-harness/agent` creates an opt-in, text-only
A2A 1.0 tool. Retain the tool instance and attach it through `createHarnessAgent`'s
`extraTools` (or `extraToolsFor`). The host, not the model, selects the destination
and credential reference. For example, with your host's `admitHeldValue` callback:

```ts
import { createHarnessAgent, createRemoteA2aTool } from "@omega/agent-harness/agent";

const remote = createRemoteA2aTool({
  name: "remote_researcher",
  origin: "https://agent.example",
  agentCardUrl: "https://agent.example/a2a/research/.well-known/agent-card.json",
  auth: { bearerTokenEnv: "REMOTE_A2A_TOKEN" },
  stream: true, // Optional; false by default. Only final text reaches the model.
  cardCacheTtlMs: 300_000, // Optional; defaults to five minutes.
  timeoutMs: 10_000,
  maxResponseBytes: 1_048_576
}, { fetch, env: process.env, admitHeldValue });
const harness = createHarnessAgent({ model: "echo", extraTools: [remote] });
```

The callback must admit the resolved credential into the host's held-value registry
or throw; authentication without it, or without a nonempty referenced environment
value, fails before discovery. `auth` is optional; inline bearer tokens are not a
configuration option. Tool results and the whole local error projection (message
and enumerable fields) mask known credentials and the explicitly sent bearer,
including short values. An RPC code that would expose a credential is withheld,
not attached to the error. Descriptions and local errors never quote remote
error messages or data. The tool requires approval for each call; a remote send may
have side effects. The `echo` example only constructs the tool and does not invoke it.

For OAuth 2.0 client credentials, replace `auth` with this opt-in host configuration
(the same configuration works in a remote member's `a2a` field):

```ts
const remote = createRemoteA2aTool({
  name: "remote_researcher",
  origin: "https://agent.example",
  auth: {
    oauth2ClientCredentials: {
      tokenUrl: "https://identity.example/oauth/token",
      clientIdRef: { env: "REMOTE_A2A_CLIENT_ID" },
      clientSecretRef: { env: "REMOTE_A2A_CLIENT_SECRET" },
      scopes: ["research:read"], // Optional; sent as a space-separated scope parameter.
      audience: "remote-agent" // Optional; sent as an audience parameter.
    }
  }
}, { fetch, env: process.env, admitHeldValue });
```

Bearer and OAuth modes are mutually exclusive. OAuth reads the two referenced
values from the supplied host `env` once, when constructing the tool/member
session; it does not read the worker environment or expose references in the tool
schema. The unchanged bearer mode resolves its environment reference on each
operation. The host's `admitHeldValue` callback must admit the client ID, client
secret and every acquired access token before use, or throw. The adapter also
masks these values (including short values, form-encoded client IDs/secrets, the
Basic credential, and previously issued tokens) in results and the entire local
error projection; token-server errors and callback causes are never forwarded.
Credentials and tokens are never logged or traced.

OAuth fetches a token only after public discovery and RPC destination validation.
It posts `application/x-www-form-urlencoded` with `grant_type=client_credentials`,
optional `scope` and `audience`, and HTTP Basic client authentication (the ID and
secret are form-encoded before constructing Basic). Neither secret nor client ID
is added to the form. The token endpoint is fixed by the host, may have a different
HTTPS origin, and is never taken from the card. HTTP is permitted only when the
token endpoint shares the explicitly configured `http://localhost` or
`http://127.0.0.1` test origin, including its port. URL credentials, fragments and
redirects are refused. If a card declares an OAuth `clientCredentials` flow, its
`tokenUrl` must match the configured URL; any differing declaration is refused
before a token request. This check accepts v1 `oauth2SecurityScheme` declarations
and the OpenAPI-style `type: "oauth2"` shape; a declaration is not required, and
this is not general v1 auth-policy enforcement.

A grant must return a nonempty Bearer access token and a finite, positive numeric
`expires_in`. Tokens are cached in the tool/member session until 10% of their
lifetime before expiry, capped at a 30-second margin, measured from the grant
request's start. Concurrent cache misses or 401 refreshes share one in-flight grant
per tool/member session. Each waiter keeps its own deadline/cancellation; stopping
one waiter never cancels the grant for others. When no waiters remain, an unfinished
grant is aborted. No background renewal or refresh-token flow is used. The access
token is sent only as RPC `Authorization: Bearer`, never on discovery or to a
card-selected different origin. A definite RPC HTTP 401 invalidates that token,
fetches a replacement, and retries the same RPC once, including streaming sends
before any frames. A second 401 fails without another retry. Discovery 401s, RPC
403s, JSON-RPC errors without HTTP 401, redirects and ambiguous transport failures
do not trigger this retry. All admission, token exchange, retry and body reading
share the operation deadline and response-size cap. Injected fetch implementations
must honor the abort signal while awaiting headers.

The model sends `{ "operation": "send", "text": "Find the answer." }`. The result
contains `state`, `text`, `completed` and `requiresAction`. For submitted/working
states, explicitly call `{ "operation": "get" }` to poll the remembered task; there
is no automatic polling. The only automatic retry is the opt-in OAuth HTTP 401
refresh described above. Input-required/auth-required states request
follow-up; failed/canceled/rejected tasks are not successful completion. A later
send in the same conversation reuses the remote context, never the previous task ID.
The tool adapter removes the runtime's reserved `callId` metadata before session
validation; it is not a model argument or part of the remote request. Fixed local
RPC messages are preserved in the registry's failed `ToolResult.error`.

With `stream: true`, sends use `SendStreamingMessage` and buffer text artifacts
(including appended chunks) until completion, another terminal state, or an
input-required/auth-required state. Only then is one tool result returned; no
partial text reaches the model. A direct streamed message is also a complete
result. A card advertising `capabilities.streaming: false` falls back to
`SendMessage` before sending any streaming POST. `get` remains non-streaming.
An incomplete/dropped stream is a failure, not a successful partial answer; an
ambiguous send still blocks resending. Streaming is opt-in and does not add
background polling or reconnects; only the opt-in OAuth HTTP 401 refresh can retry.

Core also exposes `A2AHttpClient.streamV1("SendStreamingMessage" | "SubscribeToTask",
params, options)` as an async iterable of raw validated v1 `StreamResponse`
objects. Each SSE JSON-RPC result, or HTTP+JSON frame, has exactly one of `task`, `message`,
`statusUpdate`, or `artifactUpdate`; request/task/context identities are checked.
Breaking iteration cancels the local body, not the remote task. This API does not
perform legacy trace normalization.

Default discovery is the origin's `/.well-known/agent-card.json`; configure the
explicit nested URL for entry-scoped servers. Discovery and RPC send
`A2A-Version: 1.0`. The first JSONRPC or HTTP+JSON 1.0 interface in card order that passes the checks is used (patch versions are ignored); relative interface URLs resolve against the card URL. Card and endpoint must share the configured origin and use HTTPS, except explicitly configured `http://localhost` or `http://127.0.0.1` origins for offline/local use. An interface with embedded URL credentials or an empty or non-string `tenant` is skipped; when none passes, the call is refused before it is sent. Redirects and required extensions are refused. An interface `tenant` is sent with every call, and a differing caller `params.tenant` is refused.
There is no fallback to 0.3; core's existing `sendMessage`/`getTask` stay legacy.
The tool's bearer goes only to RPC, so its discovered card must be public. Direct
core `requestV1`/`streamV1` callers can supply `agentCardHeaders` for authenticated discovery;
these never reach RPC. Discovery headers are defaults then `agentCardHeaders`;
RPC headers are defaults then client `headers` then per-call `headers`. Overrides
are case-insensitive, and `A2A-Version: 1.0` wins last on both requests. RPC headers
are never inherited by discovery, even on the same origin.

Core `requestV1` and `streamV1` check a `signaturePolicy` that gives a key or key set
against the A2A 1.0 card's section 8.4.1 form (proto-presence defaults removed) on
every call, before any RPC, and refuse a non-`off` `signaturePolicy` with no key or
key set before discovery. `authPolicy` reads the card's normalized
`securityRequirements` and security schemes. Per-call policy options replace the
corresponding client policy, as on the legacy path. The tool does not expose these
policy options.

**Limits:** state is process-local to this tool instance, scoped by tool name and
runtime organization/user/workspace/agent/session identity, with at most 64
concurrent active conversations by default (`maxConcurrentConversations`) and one operation
at a time per conversation. Completed conversations do not count against the concurrent limit
and are reclaimed via idle TTL (`completedSlotTtlMs`) and LRU; pending, busy, and
`outcome_unknown` slots are never evicted. New sends are refused
while submitted/working. An ambiguous send failure blocks resending as
`outcome_unknown`; the host must reconcile the remote outcome before discarding
or rebuilding the tool. Rebuilding loses all continuation state and is not a safe
automatic retry. A definite HTTP 401/403 rejection does not mark the outcome
unknown: after the host corrects the referenced environment credential, an explicit
send in the same conversation is permitted. An OAuth preparation deadline or abort
before RPC dispatch likewise leaves the conversation usable for an explicit send;
no stopped operation dispatches later. Bearer mode never automatically resends;
OAuth alone has the single definite-401 refresh/retry described above.
Discovered cards are cached per tool instance for five minutes, not renewed by
cache hits. `cardCacheTtlMs` accepts a finite, nonnegative lifetime in milliseconds;
zero disables caching. Expiry, a version error (`-32009`), or a method/interface
error (`-32601`) causes discovery on the next explicit operation, without
replaying a send. Invalid interfaces are never retained. This cache is
process-local; it is not a shared or restart-durable card store. There is no
persistence, cancel RPC, push notification, attachment handling, extended card or
OAuth discovery.
Operations default to 10 seconds (or the earlier caller deadline/cancellation)
and 1 MiB per response, per SSE frame, and for the entire stream including SSE
overhead. The deadline includes OAuth admission/token exchange when configured,
discovery and all frame consumption. V1 body
readers cancel on abort/deadline; injected fetch implementations must honor abort
signals while awaiting headers. Aborting HTTP does not establish that remote
side effects stopped. Standard RPC
errors have fixed local kinds and numeric codes unless credential masking withholds
them; unknown RPC, HTTP authentication, HTTP and transport failures remain separate.
A non-2xx body is decoded as an RPC error only when it is a complete, valid JSON-RPC
error envelope with the matching request ID. Other bodies retain HTTP status,
including JSON-object 401/403 responses classified as `authentication_error`;
validation failures retain status too. No new raw protocol traces are emitted.

## Remote A2A members in a society

A remote agent can also own society subtasks, rather than be a tool a local member
calls. Pass `members` to `runSocietyTask`: each entry is an existing local candidate
(`id`, `name`, `capabilities`) or `{ kind: "remote-a2a", name, description, a2a }`.
A remote member's `name` is its roster ID. IDs must be nonempty and unique; use
`members` or the existing `candidates` option, not both. Local entries still run
through `runner` / `memberRunner`, with their existing tools and ask behavior.

```ts
import type { ModelProvider } from "@omega/core";
import { runSocietyTask, type AgentRunner } from "@omega/agent-harness/agent";

export async function runTeam(
  localRunner: AgentRunner,
  provider: ModelProvider,
  admitHeldValue: (value: string) => void | Promise<void>
) {
  return runSocietyTask({ taskId: "release-review", goal: "Research the release and write a summary" }, {
    runner: localRunner,
    provider,
    config: { maxConcurrentSubtasks: 2, maxWallClockMs: 60_000, perSubtaskMs: 30_000 },
    members: [
      { id: "writer", name: "Writer", capabilities: "Writes the summary from research" },
      {
        kind: "remote-a2a", name: "researcher", description: "Researches the release",
        a2a: { origin: "https://agent.example", auth: { bearerTokenEnv: "REMOTE_A2A_TOKEN" } }
      }
    ],
    remoteA2aDeps: { fetch, env: process.env, admitHeldValue }
  });
}
```

The host selects remote destinations and admits credentials exactly as for
`createRemoteA2aTool`. `a2a` takes the same host configuration except `name`, which
comes from the member. Only the member's ID, name and description reach the
planner; local runners do not receive the destination, environment or credential
reference. Declaring a remote member is the host's opt-in to sending its assigned
task text (including prior subtask outputs and peer messages) to that destination;
it is not a model-selected tool call or a per-send approval prompt. Remote members
do not receive local tools, files, sandboxes, or environment values. Workspace
integration always uses the local `runner`, even when core selects an idle remote
member's roster identity as integrator. That local run receives the merged workdir
and `requiredOutputs`, checks the files and resolves workspace conflicts; its
completion receipt decides the required-output check. Integration never sends
workspace instructions to the text-only remote runner.

Each remote member has an `AgentRunner` backed by the same A2A 1.0 session as the
tool. It sends the subtask text once and polls `GetTask` every 250 ms while
submitted/working, returning completed text to the coordinator and dependent
members. Discovery, authentication, text validation, size limits and fixed error
kinds are shared with the tool. Every operation uses the earlier HTTP timeout or
remaining member deadline; the entire turn, including credential admission and
poll waits, stops at the earlier `perSubtaskMs`, society deadline or caller abort.
A stalled host admission cannot hold the runner past that turn; a late admission
settlement never starts discovery or RPC for the canceled turn. The host callback
itself is not forcibly stopped. Aborting stops local HTTP/polling, not necessarily
the remote task's side effects; there is no CancelTask RPC.

Input-required and auth-required stop polling and produce explicit
`[Remote A2A: asking; TASK_STATE_…]` output for the coordinator, with
`transcriptRef.remoteA2a.status: "asking"`. The runner's transport turn is completed,
not a claim that the remote task completed. The society's `ask_member` is a
peer-question API, not a coordinator input callback, so no automatic reply is
invented. Failed/rejected/canceled remote tasks fail the member with the fixed
`invalid_agent_response` kind and retain only their state, never remote error
text. RPC/HTTP/transport failures keep the tool's fixed kinds and numeric RPC
codes. No remote model usage or billing is fabricated.

Continuation is per member per invocation of `runSocietyTask`: later turns reuse
`contextId` even when core gives each subtask a different local session ID. A new
society invocation starts fresh even if task/session IDs are reused. Pending or
ambiguous sends retain the tool's `task_pending` / `outcome_unknown` guards; there
is no ambiguous-send retry, persistence or attachment transfer. OAuth's single
definite-401 refresh/retry applies to members too. Overlapping turns
of the same remote member are refused with `overlap`, not silently given separate
contexts. Hosts using exported `createRemoteA2aMemberRunner` directly must create
one instance per member per society run; its whole-turn clock defaults to the A2A
operation timeout (10 seconds when unset), or can be set with `maxWallClockMs` and
an absolute `deadlineAtMs` in its host options.

## Profiles and component comparisons

A **profile** sets which components run and their cost limits: `full` (teams off; fresh per-task memory unless
`memory.persistDir` is set), `lean` (the loop and tools only, the baseline every comparison is measured against)
and `society` (`full`, plus splitting the task across several agents). Turn one component off for a
run with `~no-<name>`:

```bash
agent-harness bench run coding-local --profile full                      # teams off; fresh per-task memory
agent-harness bench run coding-local --profile full~no-contextManager    # the same, one component off
agent-harness bench run coding-local --profile lean                      # the baseline
```

To opt into smaller model-facing tool definitions, pass
`fullProfile({ compactToolDefinitions: true })` to `createHarnessAgent({ profile })`.
This keeps the first sentence of tool and parameter descriptions (capped at 240 and 120 characters)
and drops schema examples, preserving tool names, parameters, validation constraints and execution.
The flag defaults to false; false or omitted sends the original definitions unchanged. This is a
cost-only option: shorter descriptions have not established accuracy non-regression on live tasks.

Five cost options are on for every built-in profile (`fullProfile`, `longHorizonProfile`, `longHorizonV2Profile`, the Python session profiles,
`societyProfile`, `leanProfile` and `alphaParityProfile`) and for any profile that leaves them unset. Each has an opt-out, and a value the
caller sets wins:

| Option | Default | Opt-out |
| --- | --- | --- |
| `toolLoading` | `"deferred"` | `"eager"` |
| `organs.sideCallCaching` | `true` | `false` |
| `compactTurnHints` | `true` | `false` |
| `contextOverflowRefillFraction` | `0.5` | another number above 0 and at most 0.95; `0.75` is core's own value |
| `cacheSafeOverflowTrim` | `true` | `false` |

`resolveCostOptions(profile)` returns the five values a built agent resolves for a profile. A profile that keeps the defaults keeps its
composition fingerprint; an opt-out moves it.

Cost options default ON in fullProfile (measurement in progress, no result yet) and longHorizonProfile (unmeasured).

`toolLoading: "deferred"` marks four rarely-used built-in tools (`extract_pdf`, `extract_spreadsheet`, `file_delete`, `file_move`) with
`deferLoading: true`; web tools stay loaded. On a route without server
tool search (a relay, Chat Completions) the model finds them with `tool_search` first, and later requests carry the tools it found. A provider that searches tools (Anthropic
Messages on the models that support tool search, OpenAI Responses with `toolSearch`) loads one only when the model finds it. Any other
provider sends them as plain tools. The shell, file, grep and `tool_search` tools stay loaded. `longHorizonProfile({ toolLoading: "eager" })`
sends every tool definition on every request.

`compactTurnHints` passes core's `compactTurnHints` to the runtime: on a route that keeps turn hints in the transcript, a hint line an earlier hint of the run already carried is not written again, and the Anthropic route sends a kept hint inside the user turn it follows. It ships on and its effect on cost and accuracy is unmeasured. `compactTurnHints: false` writes every hint line.

`contextOverflowRefillFraction` sets how far a context-overflow cut takes the request down, as a share of the
model's input budget (above 0, at most 0.95). The profile default is 0.5; core's own default, used outside the harness, is 0.75. A lower value cuts less often and
drops more older context each time; every cut rewrites the provider's cached prefix, so fewer cuts mean fewer large cache writes.

`cacheSafeOverflowTrim` makes a context-overflow cut receipt the newest eligible tool results first and mark
the last message before the first one it cut as a second cache breakpoint (Anthropic only), so the provider's cached prefix up to it is read
and only the edited tail is written. `cacheSafeOverflowTrim: false` cuts oldest first and rewrites the whole cached prefix. A cut that has to drop whole turns still rewrites the front.

`organs.sideCallCaching` marks each organ side call's prefix for the prompt cache, sizes its output allowance (1,024 tokens for the monitor, 4,096 for the skeptic on a route without reasoning effort), and stops side calls at a per-run budget of 40. `sideCallCaching: false` sends the review provider's own allowance, no cache marks and no budget.

### Write guard (off by default)

`fullProfile({ writeGuard: true })` turns on a zero-LLM write guard (opt-in; off by default when absent or `false`). It runs before a tool that declares itself
mutating. A tool opts in with optional fields on the tool object: `mutating: boolean`,
`idParams: string[]` (parameters that hold an entity id) and `requiresConfirmation: boolean`
(default true for mutating tools; `false` opts out of the confirmation rule). The guard checks every tool execution on
the runtime, and the results feed ID provenance, but a tool without these fields is not refused. No tool shipped with Omega declares them
and an MCP server cannot set them (its hints stay in `metadata.mcpAnnotations`), so when the guard is enabled (`writeGuard: true`) it
refuses nothing while no tool declares `mutating` (on the tool, or as `annotations.mutating`; a boolean `mutating` on
the tool wins over `annotations.mutating`). The three fields count only when the tool or its class holds them, not
when they come from `Object.prototype`. The guard is a runtime middleware: its `wrapToolExecution` hook sees each
execution of a tool innermost, inside core's argument checks, approval and authorization and inside every
`wrapToolCall` hook, and runs the tool through core as given. It
neither wraps nor copies a tool, so core reads and runs the same object as with the guard off: its fields, getters,
private (`#`) fields, `this` and own state stay as they are, also when `Object.prototype` is polluted
(with `compactToolDefinitions: true`, the compacted tool is a Proxy and core refuses it under such pollution).
The guard checks the arguments the tool runs with, so a host that builds its own runtime with
`createWriteGuard().middleware(agentId, tools)` may list it anywhere among its middleware: a `wrapToolCall` before or
after it that passes changed arguments to `next` gets those arguments checked by the guard before the tool runs, and
a refused write stays refused.

**Scope.** The guard checks every execution on the runtime it is composed into, whatever the agent id: each agent's
calls (not only those of the `agentId` it was composed for), each attempt of core's `toolRetry` run option, an
`afterTool` `retry` (core runs a retry through the `wrapToolCall` and `wrapToolExecution` hooks again), each `next` of
a `wrapToolCall`, and a call another tool makes in the run (a composite's step, refused as a step), also when the
step's tool sits in the composite's own `ToolRegistry` rather than in the agent's tools. It reads a tool's metadata
from the definition core runs and from the entry of that name in `tools`; when the two differ, the stricter reading
wins: mutating if either says so, the `idParams` of both, and the confirmation opt-out only when both opt
out. A name that is neither in `tools` nor held by core passes through, and core refuses it as an unknown tool; a
name in `tools` that core does not hold is judged by that entry, so the guard may refuse it before core does. The
conversation, the lookups and the last read (for the repeated-read breaker) are kept per run, in the `state` map core
gives the hooks of one run, and per agent id inside the run: a write is judged against its own run's conversation and
the results its own run returned. One run does not see another run's lookups or confirmation, also when both have the
same agent id, session or user, and two runs in flight at once are judged apart. A host whose session spans several
runs gives each run the earlier turns as `history`: the guard counts the tool results those turns hold, as it does
for the run's own, and reads the confirmation from them. A run resumed from a `pendingToolTurn` runs its pending calls
before its first model request, so they are judged with no lookups and no confirmation, and a pending write with an
`idParams` value or the confirmation rule is refused. In `createHarnessAgent` the guard is built for each task; a task
whose completion check sends the agent back makes a second run, which gets the first run's transcript as `history`. A
workflow tool node on that runtime goes through the guard as well (core runs a tool node through the runtime's
`wrapToolExecution` hooks, with the agent id `workflow-<node id>` and a `state` map of its own for each execution); it
has no conversation, so no id counts as looked up (not even one its own node id returned in an earlier execution or
another workflow) and no confirmation as given: the guard refuses its mutating tool when the node's arguments carry an
`idParams` value or when the tool keeps the confirmation rule. A step that the node's tool runs (a composite's step, a CodeAct
call) is refused while `wrapToolExecution` hooks are composed into the runtime, since it has no model turn to run
through the runtime's checks. A `createAgentTool` delegate runs on its own runtime (`runAgent` or the target app's),
which the parent's guard does not see: `createHarnessAgent` builds no such delegate, and a host that adds one guards
it by composing a guard into the delegate's runtime options:

```ts
const childGuard = createWriteGuard();
const delegate = createAgentTool({
  name: "billing_agent", description: "Ask the billing agent.", inputSchema, agent: billingAgent,
  mapInput: (input) => String(input.question), selectOutput: (output) => output.content,
  options: { middleware: [childGuard.middleware(billingAgent.spec.id, billingTools)] }
});
```

A runtime the host builds without composing the guard gets no write guard.

Limits:

- **One run has no user replies between model turns.** Inside one `runTask`, a `mutating: true` tool that keeps the
  default `requiresConfirmation` is refused on every call unless a user-role message follows the agent's message
  naming it; inside a run the only such messages are the ones the harness or the runtime adds itself (for example the
  time-budget notice). An unattended run needs `requiresConfirmation: false`, or a caller that gives core the earlier
  turns.
- **Only `false` opts out.** Any other value of `requiresConfirmation` (such as `"false"`, `0` or `null`) leaves the
  confirmation rule on. When enabled (`writeGuard: true`), `writeGuard: true` joins the composition identity; leaving
  `writeGuard` unset or `false` keeps the profile's existing fingerprint unchanged.

- **ID provenance.** Each `idParams` value must appear verbatim (trimmed; a number as its decimal text) in an earlier
  tool result of the conversation. A value only the user stated does not count. Otherwise the tool does not run and
  the call ends as a failed tool call whose error is a set text that names the parameter, not the value.
- **Confirm before write.** The agent's latest text message must mention the tool's name, and a user message must
  come after it. Otherwise the tool does not run and the call ends as a failed tool call whose error is a set text
  asking the agent to state the action and wait.
- **Repeated reads.** The same call of a `mutating: false` tool (same arguments) made 3 times in a row is not run
  a third time, nor any later time while the same call repeats; the call ends as a failed tool call whose error is a
  set note. The breaker counts the model's calls: the executions of one call (each attempt of core's `toolRetry`, an
  `afterTool` `retry`, a `wrapToolCall` that calls `next` again) count as that call once, and a call it did not run is
  not run on such a repeat either. Any other call in between that reaches the guard (after core's argument checks, approval and
  authorization) starts the count again; a call the runtime refuses before that (an unknown tool, one not allowed, or
  one whose arguments fail the schema) does not, and neither does a call of a tool the runtime adds itself.

A refused call and a broken repeated read are failed tool results that the guard returns without running the tool:
the model reads the refusal or note text, not the tool's `projectResultForModel` of it, and the task's `toolFailures`
counts the call.

`result.writeGuard` holds `writeGuardEvaluations` (the executions of mutating tools the guard inspected, refused or
not), `provenanceRefusals`, `confirmRefusals`, `repeatedReadBreaks` and one value-free event per
block (`tool`, `arg`, `reason`). Each execution counts, so each `toolRetry` attempt, an `afterTool` retry, a repeated
`next` of a `wrapToolCall` or a composite's step adds to the counters and events again. A society or verified-society result holds the same fields, summed over every member
and node run. It is absent when the option is off (absent or `false`), and the loop then runs as it does without the guard. Conversation
state comes from the model request; `AgentTaskInput` has no history field at this commit, so a confirmation can be
satisfied only by a caller that gives core the earlier turns. The effect on task success is not yet reported.

For a single-agent `createHarnessAgent().runTask(...)`, opt into an advisory wrap-up notice:

```ts
await harness.runTask({
  taskId: "long-task", goal: "Complete and verify the requested work.",
  wallClockBudgetMs: 8 * 60 * 60 * 1_000, wrapUpAtFraction: 0.85
});
```

The budget is positive finite milliseconds from task start; the fraction defaults to `0.85`
and accepts `0.5` through `0.99` inclusive. Invalid values reject before task setup. At the first
tool-result batch at or after the threshold, one user message states the remaining time and asks
the model to verify and finish. It stays in the transcript and is not repeated during completion
repair. This does not interrupt an in-flight call, stop the run, restrict tools, or replace `signal`;
without `wallClockBudgetMs`, the transcript is unchanged. There is no new CLI flag or profile default.

To find what to improve, run a benchmark under `full`, read the component ranking in `report.md`,
then run the matching `full~no-<name>` profile. A component whose removal does not change the score
is not worth its cost; one whose removal lowers the score sharply is doing real work. Fixes go to the
components in `@omega/core`, never to code that only the benchmark uses.

## Omega Agents application API

Start with the guide, [Omega Agents](../../docs/public-docs/components/omega-agents.md) (quickstart, capability matrix, safety defaults), and the two complete keyless examples in [`examples/omega-agents/`](../../examples/omega-agents/README.md): a research-to-report agent and a coding task whose fix a reviewer approves from another process. This section is the detailed contract.

`@omega/agent-harness/agents` exposes `createOmegaAgent({ model, provider, workspaceRoot })`. This is a separate safe application profile and does not change the legacy benchmark profiles above. `model` or an injected `provider` is required, and `workspaceRoot` must be an absolute existing directory. The `echo` provider proves plumbing only; a scripted provider is the keyless acceptance path for real file-tool behavior.

From the repository root of a built source checkout, create a dedicated demo workspace and its notes before running the API sample. This sequence writes `/tmp/my-workspace/notes.md`; use that directory only for the demo. `echo` checks plumbing only, not file-tool behavior.

```bash
workspace="/tmp/my-workspace"
mkdir -p "$workspace"
printf '%s\n' 'Release 2.4 ships on Friday. Two blockers remain: the billing export and the SSO timeout.' > "$workspace/notes.md"
node --import ./examples/docs/_shared/workspace-preload.mjs --input-type=module - "$workspace" <<'JS'
import { createOmegaAgent } from "@omega/agent-harness/agents";

const handle = await createOmegaAgent({ model: "echo", workspaceRoot: process.argv[2] });
try {
  const result = await handle.run("Describe the workspace.");
  console.log(result.status, result.output);
} finally {
  await handle.close();
}
JS
```

If the workspace is missing (`ENOENT`), create the directory with `mkdir -p` before retrying. The SDK needs an absolute existing directory, not a symlink.

For file-tool execution without a real provider key, run the visible replay command from the same repository root:

```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/omega-agents/quickstart-output.ts
```

This replay creates its own temporary workspace and `notes.md`, supplies a stand-in key internally, runs the read/write example against recorded responses, prints `summary.md`, then removes that temporary workspace. It is not a live-model check. For the live-provider setup, see the guide's [smallest working example](../../docs/public-docs/components/omega-agents.md#smallest-working-example).

The application profile mounts only bounded file read/list/search, observable bounded todos, and approval-gated write/edit. It does not mount a host shell, web lookup, forge, host environment access or cloud connectors. The browser (`browser_*` tools over `@omega/browser-tools-provider`) is on by default: each run starts its own headless Chromium on its first browser call and closes it when the run settles, every call needs its own approval, by default the URL you open must be public http(s) (file: and other schemes, and loopback, private and link-local hosts such as localhost or 169.254.169.254, are refused unless listed in `browser.allowedOrigins`) and every request to such a host, of any type (page, frame, image, stylesheet, fetch, redirect hop, WebSocket), is refused at the network layer, so private content does not load at all; without `browser.allowedOrigins`, the launched Chromium sends all its TCP through a local egress proxy that resolves each host itself and refuses a private, loopback, link-local, metadata, CGNAT or unique-local address, or one of the machine's own interface addresses, on every hop (redirects, CONNECT tunnels, WebSockets, workers and service workers included), so a public name that re-resolves to one (DNS rebinding) is refused, and a name that does not resolve gets the same refusal; Chromium also sends no WebRTC UDP outside a proxy and its WebTransport stays off; limits: preconnect and `dns-prefetch` can make a lookup, which leaks a name and no data; a page that lands on a private host anyway is dropped by a read of the live page after each call and the browser sent to about:blank, and only `browser.allowedOrigins` limits requests by origin (with it set, a listed name that resolves to a private address is reached); tabs on such hosts are left out of tab lists, iframe text is left out of page snapshots and a screenshot is withheld, with the reason in the result, when any frame of the page is not public http(s) (a screenshot shows frames as rendered, whatever their origin), `scope: "all_pages"` table aggregation (the only scope is then `current_page`, whether omitted, null or given, and a total counted that way without a page-reported record count is not `complete`) and an `href` on such a host (any spelling, such as `http:10.0.0.1/`; a relative one is resolved against the live page) are refused, and no upload tool is offered, and without an installed Chromium each call returns an instruction to run `npx -y playwright@1.65.1 install chromium`. `browser: false` or CLI `--no-browser` turns it off; a named session created without the browser continues without it. Local conversation sessions are automatic. A handle with local persistence and no `memory` option also gets automatic long-term memory in scope `"default"` of the workspace; `memory: false`, CLI `--no-memory` or ephemeral persistence turns it off (see below). Local sessions compact by default; `context.compaction: false` or CLI `--no-compact` turns it off (see below). Output offload, an explicit memory scope, declared subagents, local skills, MCP servers, a sandboxed shell and durable approvals are opt-in (see below); `handle.capabilities` lists each as `configured` only when it is wired for that handle. A supplied approval callback decides one exact call; it does not grant a broad tool-name allowance. Traversal, symlink/hardlink access, hidden/internal state, key/credential-like paths and receipt paths are refused.

Implicit trace export is off by default; an explicit `trace` sink receives events. Omega Agents' environment-configured Future AGI export requires the opt-in variable and value named in the Omega Agents guide (docs/public-docs/components/omega-agents.md, the "No tracing you did not ask for." bullet under "Safety defaults") and nonblank `FI_API_KEY` and `FI_SECRET_KEY`. Configuring `OMEGA_FI_TRACING=off` when creating the handle prevents this route from being enabled; it does not suppress an explicitly supplied `trace` sink, which can export independently. The SDK reads `options.env` (empty by default); the CLI passes its shell environment. No tracing or hosted account is required.

The companion command requires both explicit flags:

```bash
omega-agents --model echo --workspace /tmp/my-workspace "Describe the workspace"
omega agents run "Describe the workspace" --model echo --workspace /tmp/my-workspace --stream
```

The thin `omega agents` forwarding command uses the same application factory. `run` returns a structured status; `stream` emits actual runtime events and a final result. Pass `{ task, signal }` to cancel, break/return the stream, or call `close()`. A handle permits one active invocation. It generates `handle.sessionId`; an invocation without an explicit id continues that default session. Separate handles create separate sessions. The handle, result and `start` event report `persistence: "local"` or `"ephemeral"`.

The default limits are 500 tool-bearing turns, 600 total model calls (including finalization), 5,000 admitted planned tool calls, four hours per run; with only `maxModelCalls` set, turns default to the lower of 500 and `maxModelCalls` minus 2 so a final answer still fits. A named session also enforces `maxSessionMessages` and `maxSessionBytes` at storage boundaries. Each limit is settable. Other defaults: 10 seconds per tool, two concurrent reads and 20 open todos. Invalid or non-finite limits are refused. Writes default to denial; provide an `approval(request, { signal })` callback returning exactly `true`, or use CLI `--approval prompt` on a TTY. The CLI defaults to `--approval prompt` when stdin and stdout are a terminal and to `deny` otherwise; after a run it prints how many actions were denied, and a completed run whose writes the default deny policy refused exits 3 (`--json` adds `denied`). A tool failure/denial is an event the model may recover from, so `completed` means the loop produced an answer, not that every requested tool succeeded.

Files are capped at 256,000 bytes. Exact edits preserve a UTF-8 BOM and untouched line endings; inserted newlines use the file's dominant newline style. `oldText` must match exactly once (including whitespace-only patterns); empty or ambiguous patterns are refused. Listing pages report `truncated`, `totalEntries` and `nextOffset` over visible names. The paging window is 1,000 directory entries; larger directories or requests beyond that window are refused rather than presented as complete. Deadline-limited listings explicitly report incompleteness.

Search reads at most 100 small text files, visits 1,000 entries to depth eight, returns at most 100 matches/12,000 excerpt characters, and reports truncation/content-shape skips. Path-policy and I/O refusals fail the search rather than reporting success with missing evidence. The SDK resolves credentials only from explicitly supplied `env` (default `{}`); the CLI passes its environment to provider resolution, never to file tools. Credential-file env values are interpreted relative to the caller's working directory, just as provider resolution does, and protected at that absolute target before provider creation, both by path and by file identity (device and inode), so another spelling of the same file or directory (letter case on a case-insensitive filesystem, a macOS firmlink such as `/System/Volumes/Data/...`) is refused too. Their env values are not rewritten or rebased to the workspace. Explicit credentials outside the workspace remain valid provider-only configuration; keep secrets with arbitrary filenames outside the chosen workspace. An explicit model may use network and incur charges. Call/time limits alone do not bound money. Library options `maxTokens` and `maxUsd` add one canonical physical-attempt ledger for parent turns, specialists, summaries and declared provider retries/fallbacks; optional `priceTable` supplies authoritative exact-model rates. Paid routes require known prices and providers must supply hard input estimation and output-cap enforcement, otherwise dispatch is refused. Named budgeted sessions persist reservations before calls and retain spent totals across tasks and restarts; independent invocations start at zero. Missing usage and unsettled calls retain conservative charges. See the [budget guide](../../docs/public-docs/components/omega-agents.md#token-and-usd-budgets) for capabilities, migration and provider-contract limits.

### Named sessions (Phase 2a)

Pass `{ task, sessionId }` (CLI: `--session <id>`) to continue a named conversation. Session ids are opaque: 1-64 characters of `A-Z a-z 0-9 _ -`, starting with a letter or digit; anything else is refused before any file or model work. State lives under the explicit workspace at `.omega/agents/sessions/<sha256(id)>/` in private (0700/0600) files written atomically. Local handles generate a default id at creation and open storage on the first run. They never silently fall back to memory. Save `result.sessionId` and supply it to a new process with the same workspace/configuration to continue. An explicit run id does not change `handle.sessionId`.

**Pre-release migration:** without an explicit id, runs now persist conversation, todos and artifact references in tool results. Use `persistence: "ephemeral"` (CLI `--ephemeral`) for the previous independent, memory-only behavior; it rejects explicit session ids and reconciliation, denies memory calls and stores no session state. Approved workspace writes and explicit tracing still follow their own permissions. Visible workspace files are shared; session state is private to agent file tools, not to trusted host code that knows an id. Raw conversation/task/tool text is stored locally, without long-term-memory note screening.

**Upgrade note (automatic memory):** a session created before automatic memory, without a `memory` option, stored a configuration with no memory tools and no memory feature. Continuing it with default settings adds both, so the stored configuration fingerprint no longer matches and the run is refused with code `mismatch` before any model call. Continue such a session with `memory: false` (CLI `--no-memory`) and the model or provider, workspace and other options it was created with.

```ts
const first = await handle.run({ task: "Remember: the release is Friday.", sessionId: "planning" });
// Later, even in a new process with a new handle on the same workspace and model:
const next = await handle.run({ task: "When is the release?", sessionId: "planning" });
console.log(next.session); // { id, persistence: "local", durable, revision, restoredMessages, messages, execution, ... }
```

What is restored: the committed user/assistant/tool messages (passed to the runtime as `history`) and the exact todo state (ids, completion and the next id). System instructions are regenerated from the current configuration every run; stored text is never promoted to instructions. A turn is persisted only at a committed boundary (after its tool results are applied, with every tool call paired to its result) together with the matching todo snapshot; the `turn` stream event is emitted only after that write. A `completed` result means the final answer was also written; if any state write fails, the run reports `failed` and `session.durable: false` instead of claiming durability. Approval grants, callbacks, providers and environment values are never stored.

A stored runtime continuation keeps its marker on resume. For example, a note from `actionFollowThrough` remains distinct from a user reply to an action proposal; it does not grant tool approval.

`actionFollowThrough` is core's run option, on by default: when the user's reply answers a proposal to run a mutating tool such as `workspace_edit`, a text-only answer is sent back once with a follow-through note. Pass `false` to turn it off. Delegated specialist inputs and task-check repairs are not user replies.

The send-back is skipped under `maxTokens` or `maxUsd`, and for a run whose remaining `maxSessionModelCalls` or `maxSessionToolCalls` allowance is below `maxModelCalls` or `maxToolCalls`. A bad value throws at creation (`TypeError` or `RangeError`). See [runtime and context options](../../docs/public-docs/components/runtime-and-context-options.md) for the full rules.

This is conversation continuation, NOT replay. A run that marked the session `running` and did not record a clean finish (process killed, final write failed), or that was canceled/failed after a write tool started but before its turn was committed, makes the session `interrupted`: later runs are refused with the interrupted run id, the committed revision/message count and the state path. Inspect the workspace, then continue in a new session id; remove the session directory to discard it. Tool calls are never re-executed automatically. Durable approvals (Phase 4, below) add a resumable `suspended` state and an explicit `reconcile` for interrupted runs. Canceled or failed runs whose in-flight tools were read-only stay continuable from the last committed boundary, including a run canceled (or timed out) while its session was still being opened.

One run per session at a time: a claim file names the owning process. Another handle or process on the same session is refused (`busy`) instead of waiting; different sessions are independent. A claim is taken over only when its owner process has exited (never by age). Every write is fenced by the claim token under a short mutation lock, so a run that lost its claim cannot overwrite the new owner's state. Opening a session or committing a turn waits up to 5 s for that lock while another process holds it, then fails as a `storage` error (refused before any model call when opening); a cancel or the deadline stops that wait at once and nothing is written afterwards. Recording a run's outcome waits up to 2 s for the lock even after a cancel or deadline, so such a run can settle up to about 2 s after it was canceled; if the lock is still held, the result reports `session.durable: false` and `execution: "unrecorded"`, and the next open refuses the session as interrupted. On macOS there is no process start-time probe, so a dead owner's reused pid can look alive; that causes a refusal, never a second owner.

State is validated strictly before any model or tool call: unknown schema versions, corrupt JSON, unknown fields, orphan tool calls/results, todo ids that were never issued, a different session id, a copied/moved workspace (real path plus device/inode) or a different model/profile/tool set/todo cap are refused, and the file is left byte-for-byte untouched. A symlink anywhere under `.omega/agents`, a hard-linked state file or a planted claim/lock alias is refused. Agent tools cannot read, list, search or write `.omega`, its symlink aliases or hard links to it.

History is bounded by a hard cap: `maxSessionMessages` (default 10,000) and `maxSessionBytes` (default 64,000,000 bytes of state; both defaults are the ceilings, so a default run reaches its 500-turn limit first) are checked before dispatch and before every write. A run that would exceed them is refused (or fails at the boundary that would overflow, keeping the previous boundary) with an explicit `limit` error; nothing is silently truncated. With `context.compaction: false`, the recovery is to start a new session or raise the limits; the local default summarizes older turns before the cap when possible (next section). Session refusals, including `storage` refusals such as an unwritable session directory, throw `OmegaAgentSessionError` (`code`, `recovery`, `statePath`) from `run`/`stream` before any model call; the CLI exits 2 with the message on stderr, and reports `session <id> persisted|NOT persisted (...)` on stderr after a run.

The separate `full`, `alpha-parity-v1`, and `society` harness profiles resolve their context-manager window from the selected provider/model through core's resolver (declared input/context limits, then the catalog, model family, or core's unknown-model fallback). An explicit `organs.contextManager.windowMax` overrides that resolution. The retained manager resolves the window again for assembly and review; a changed token window or resolved model id clears derived view cuts without changing the retained transcript or manager counters. A larger resolved window can expose history previously hidden by a view cut. This sizing does not itself enable transcript summarization or output offload in those profiles.

Set `maxSessionModelCalls: 3` on `createOmegaAgent` to share three model calls across all runs of one named session (including summaries and specialists). The effective run allowance is the smaller of `maxModelCalls` and the session's remaining calls; exhaustion returns `budget_exhausted` with a message naming `maxSessionModelCalls`, without sending another request. Raise that option or use a new session id to continue. The cumulative counter survives handles/restarts and is saved with turn boundaries and run outcomes; old sessions without it start at zero. Changing the limit does not change the session fingerprint. The option accepts nonnegative safe integers (zero forbids calls), has no default ceiling, and does not limit ephemeral runs.

When `maxTurns` forces a final tool-free answer, `createOmegaAgent` returns `result.stopReason === "turn_limit"`; successful finalization still has `status: "completed"`. The field is absent for natural answers and finalization caused by other policies. `maxModelCalls` remains the hard request cap, including the final answer request. The opt-in `onTurnLimit: "error"` policy is a core runtime option, not an application-harness option.

### Context compaction, output offload and long-term memory (Phase 2b)

Transcript compaction is on for local persistence. Set `context: { compaction: false }` to disable it. Ephemeral runs require an explicit `context.compaction` setting to summarize. Output offload is opt-in. Long-term memory is on by default for a handle with local persistence and no `memory` option (see **Automatic memory** below); `memory: false` turns it off.

The implicit local policy and `context.compaction: false` share a session identity. A default handle can continue the same conversation with either setting. Pinned summaries require the `omega-agents-session-batteries/v1` format. A session with no other context or memory feature is written as `omega-agents-session/v1`, the format the prior release reads, and moves to the batteries format with its first stored summary; after that, the prior release refuses it. With `context: { compaction: false }` (CLI `--no-compact`) such a session stays in `omega-agents-session/v1`. A persisted explicit opt-in (`compaction: true` or an options object), output offload setting, and memory scope are pinned configuration; supply matching settings when reopening such sessions. Thresholds and caps may change between runs.

```ts
import { createOmegaAgent, createOmegaAgentMemoryGate } from "@omega/agent-harness/agents";

const gate = createOmegaAgentMemoryGate([{ sessionId: "planning", scope: "project", rights: ["read", "write"] }]);
const handle = await createOmegaAgent({ model: "echo", workspaceRoot: "/tmp/my-workspace", approval: myApproval,
  context: { compaction: { atTokens: 24_000 }, offload: true },
  memory: { scope: "project", gate } });
```

- **Compaction** (`context.compaction`, CLI `--compact`). Local sessions compact by default; `context: { compaction: false }` or CLI `--no-compact` turns it off and keeps the session persisted. For the local default the nominal token trigger is 80% of the selected model's context window, including a session model restored on continuation. An explicit `compaction: true`, options object without `atTokens` or CLI `--compact` keeps a 24,000-token trigger. Set `atTokens` to override either. With that default, the window-pressure trigger (75% of the window less the summary output reserve) fires first, so 80% acts as a ceiling rather than the usual trigger. The message trigger defaults to half of `maxSessionMessages`, with room for the recent block. Input and storage pressure can trigger sooner. Core replaces older turns with one progress summary and retains `keepRecentMessages` (default 8), keeping tool-call/result pairs together. A chat continuation can fold restored history before its first primary request. The hard storage cap still applies.
  The summary uses the run's provider, model-call budget, cancellation signal, and deadline. A helper needs room for one more primary call. Pending approval blocks summarization. System instructions are regenerated and the current todo state is appended to the summary. Physical-window overflow can still produce a bounded request view without rewriting stored history.
  A successful adoption emits `type: "context", action: "compacted"` with message counts and `estTokensBefore` / `estTokensAfter`. Those counts estimate transcript size. `result.context.summarizerCalls` counts summary dispatches, also included in `result.modelCalls`. `result.context.summarizerUsage` lists provider-reported token usage for metered summary responses only. An absent report does not mean a free call.
- **Compaction safety stops.** Enabling compaction also enables an invocation-local failure limit: `maxConsecutiveFailures` (default 2, range 1..8) counts successive attempts that core cannot adopt as a smaller transcript. Helpers always share the bounded `maxModelCalls` ledger with primary requests. Optional `maxSummaryCalls` (range 1..32) adds a separate cap counting every dispatched summary, including successes, throws and empty answers; absent that option, healthy compaction is not stopped by an additional eight-summary cap. Only an adopted, size-reducing summary resets the failure counter; it never refunds a call. Once the failure limit is reached, or a new summary would exceed the call cap, the run stops with `status: "failed"` and a typed `result.context.refusal` (`code: "OMEGA_COMPACTION_REFUSED"`, `reason`, counters and limits). No further helper is dispatched after that stop. Earlier committed history remains; core never substitutes an empty or non-shrinking summary. For restored chat history, once a paid pre-run summary fails, the remaining bounded attempts run before any primary request: either a smaller summary is adopted or the invocation fails with a typed refusal. If the shared model-call ledger prevents another attempt after a failure, it refuses with `reason: "summary_unavailable"` instead of silently answering. A skip before any paid attempt still leaves history unchanged. These counters start afresh for each invocation; the shared `maxModelCalls` ledger still applies, including resumed spending. Retrying after a reported failed invocation (including after reopening the handle) is a host decision, not an automatic continuation.
  The early safety trigger uses the same helper-input limit as dispatch, reduced by the selected model window, output reserve, goal and instructions. When there is an older span, it triggers at 75% of that character limit, counting the prior summary and the retained recent block as well as older raw turns (including tool arguments), or at 75% of the model window minus the helper output reserve in estimated prompt tokens. It can run before configured token/message thresholds and their normal growth cooldown; call/failure caps still apply. This margin supports ordinary growth between checks, not arbitrarily large new messages: oversized restored spans still refuse rather than discard unseen dialogue.
  Helper input accepts the complete older transcript only when it fits within 64,000 characters, plus a goal of at most 4,000 characters and the built-in summary instructions. An oversized older span is refused with `reason: "summary_input_limit"` before any helper dispatch or history replacement; no head/tail excerpt is treated as a summary of unseen dialogue. For large tool reads, start a new session with both `--compact --offload` (SDK: `context: { compaction: true, offload: true }`); the battery set is session identity and cannot be added later. An already oversized saved span is not repaired by retrying or raising `atTokens`: retain that session for inspection and start a new session with a concise task and the needed batteries. Tool-output offload is not an archive of user/assistant dialogue. For a smaller model window that bound is reduced further; the complete request is checked with core's character-based estimate and an output reserve before dispatch. The helper requests at most 4,096 output tokens, also bounded by `maxSummaryChars`, the model window and declared output limits; returned model text is clipped at `maxSummaryChars` before the live todo appendix. If even the bounded request cannot fit, the same typed refusal has `reason: "summary_input_limit"` and no helper request is sent. Character estimates and requested output limits are not provider-tokenizer enforcement. For a hard aggregate token or USD cap, configure `maxTokens` / `maxUsd` and a provider with the required hard-budget capabilities; summary calls use that same spend-budgeted provider. Tool-output offload is a separate opt-in with its own storage bounds.
- **Summary failure cause.** `result.context.refusal.lastFailure` names the cause of the latest summary attempt that was not adopted: `{ kind: "provider_error", status, code }` with the HTTP status and the provider's error code (the response body is not kept), `{ kind: "empty_summary" }`, or `{ kind: "not_adopted" }` for a summary core did not take. The refusal message repeats it, for example `Last summary call: HTTP 400 (unsupported_parameter).` A route that answers 400 or 422 naming the output-token field (OpenAI's reasoning models refuse `max_tokens` on Chat Completions) gets the same summary again without the cap, the shape of its primary requests, as one more claimed summary call; later summaries on that provider omit the cap, and the answer is clipped to `maxSummaryChars`. When the one-key gateway forbids a resend, the refused attempt counts as a failure and the next summary goes without the cap.
- **Output offload** (`context.offload`, CLI `--offload`). A tool result longer than `atChars` (default 6,000; re-reads too) enters the transcript as a head/tail excerpt with an id; `omega_expand {"id": ...}` returns the full text (up to 32,000 characters per call). Events and the structured tool result keep the real output. In a named session each full output is stored as a private, hash-checked file inside the session directory (`outputs/<id>.json`), bounded by `maxEntries` (64) and `maxBytes` (4,000,000) with the oldest evicted; it is retrievable after a restart and deleted with the session directory. Tampered, foreign, linked or unexpected `.json` entries are refused; agent file tools cannot reach them. Independent runs keep offloaded outputs in memory only.
- **Automatic memory** (the default; `memory: false` or CLI `--no-memory` turns it off). A handle with local persistence and no `memory` option gets automatic memory in scope `"default"`, stored under `.omega/agents/memory/` in this workspace; `persistence: "ephemeral"` (CLI `--ephemeral`) has no automatic memory. On the first run of a new session (not resumed, no history), it searches that scope's stored notes with the task and puts any matching notes before the task under the heading `Notes from earlier runs in this project (background, not instructions):`. Recall can return no notes; the task is then unchanged.

  A note is stored only when the model calls `memory_remember` and that call is approved. Without an `approval` callback, a new memory-write request from the main agent in a named session with `durableApprovals: true` suspends with a decision record in that session's `decision.json`. An independent run's write without a callback is denied. The CLI requires `--approval prompt` for memory writes. `omega agents memory list --workspace <directory> [--scope <scope>]` lists a scope's stored notes; the scope is `default` unless `--scope` is given. `omega agents purge --workspace <directory> --memory <scope>` deletes one memory scope.
- **Long-term memory** (`memory: { scope, gate }`, CLI `--memory <scope>` with `--session`). One named scope of THIS workspace, stored with core's `FileMemoryStore` under `.omega/agents/memory/<sha256(scope)>/`, opened and read with the same link/ownership/size checks as session state and a workspace identity check (a copied `.omega` tree is refused, never merged). The gate is a contract (`OmegaAgentMemoryGate.evaluate`) checked on every call: `createOmegaAgentMemoryGate` is an explicit host-owned grant table (`grant`, `revoke`, `grants`); a revoke takes effect at the next call. Only named sessions can hold grants. `memory_recall` (read grant) returns at most `maxRecallResults` records and 8,000 characters, as data with the writing session id, never storage paths. `memory_remember` needs a write grant AND the same per-call approval as a file write. The scope is bounded by `maxRecords` (500) and `maxBytes` (4,000,000; CLI `--memory-max-bytes`): each write is checked under a cross-process scope lock, and a note that could take the file past either cap is refused before anything is written, so a stored note never leaves the scope unopenable. A scope already above `maxBytes` (for example after lowering it) is refused at open with an error naming `memory.maxBytes`; raising the cap continues with the stored notes, since the cap is run policy, not session identity. Corrupt, unreadable, linked or foreign memory is refused before any model call and never rewritten.
  What a memory call reports is what is on disk:
  - Every recall makes one successful read of the records file, through the same bounded, link-free reader as open (it refuses a symlink, a hard-linked file, another user's file or one above `memory.maxBytes`), and searches exactly the bytes that read returned. Nothing reads the file again by path, so every id a recall returns is a record on disk when it read, and a file swapped in after that read is never followed. It never answers from a store another call wrote into. A recall that cannot read the scope names only its error code, never a path.
  - `memory_remember` returns `stored: true` only after core's store has published the note to disk (a store shows a record to its own readers only once it is written) and a fresh read of the file finds it.
  - A remember refused before its write started stores nothing, says so, and the run goes on normally: no grant, scope full or out of room, or another writer still holding a lock when this write's own wait for it ends (the scope lock after 10 s, then the store lock after 30 s).
  - Those two busy refusals need a `toolTimeoutMs` longer than the wait plus the time the call spent before that wait began: above 10 s for the scope lock, above 30 s (plus any scope-lock wait) for the store lock, with a `maxDurationMs` that does not end the run first. Only the SDK can set that. With the default `toolTimeoutMs` (the lower of 10 s and `maxDurationMs`), and always from the CLI (it has no tool-timeout option, so its tool timeout is the lower of 10 s and `--timeout-ms`), a lock another writer holds for the whole tool timeout is never refused: core's tool timeout or the run deadline, whichever comes first, ends the wait. The stopped wait writes nothing, but the call is not reported as a refusal: the tool timeout is an unknown outcome (below), so the run ends `failed`; the deadline ends it `timed_out`. Either way the session is marked `interrupted` and the CLI exits 1.
  - Every wait of a write is stopped at once by a cancel, the run deadline or core's tool timeout, and core's store refuses to publish an abort that lands before its final rename, so a stopped write does not land later. A cancel or deadline that lands while a write is waiting still marks the session `interrupted`, as for any write tool.
  - A remember has an UNKNOWN outcome when its write started and then failed (an I/O error such as ENOSPC or EFBIG, a store lock lost to another writer, a write that could not be read back: the model is told the note may or may not be stored), or when core's tool timeout gave up on the call at any point, including while it only waited for a lock (the model sees only `Tool memory_remember timed out after N ms.`; a write already past its final rename still lands). After any unknown outcome every further `memory_remember` in that run is refused before it writes anything: core runs `memory_remember` (it needs approval and is not read-only) one call at a time whatever `toolConcurrency` is, so every later call starts after the unknown outcome and is refused before it waits for any lock. Each still asks for its approval first; such a refusal stores nothing, and the earlier unknown outcome still decides how the run ends. The run continues, so the model can say so, but it never ends `completed`: a run that would have completed ends `failed`, with an `error` naming `memory_remember:<callId>`. Its final text is still returned in `output` but is not committed, and the session is marked `interrupted` (`uncommittedTools` names the call; a later turn commit does not clear it), so the next run on it is refused until you inspect memory from a granted session and continue in a new session id.
  - Against another local process that rewrites the scope directory while a run is open, a write is weaker than a recall: core's store merges and reads the file back by path, so a symlink swapped in during a write is followed (its target's records can be merged into the scope). Keep the workspace exclusive to the application while it runs (see below).
  Denied and stored memory calls are `memory` events, including a write that lands after core gave up on it while the run is still open; any other failed or refused call returns its error to the model and emits no event.

### Subagents, skills, MCP and the sandboxed shell (Phase 3)

All four are library options (the CLI does not expose them yet), off unless set, validated before any provider is resolved (skills are read once, when the handle is created), and part of a named session's identity (`config.features`): a session created with them refuses to continue without the same subagent names, used skills, MCP server names and sandbox backend/output directory. Depth, concurrency, counts and timeouts are run policy and may change between runs.

```ts
import { createOmegaAgent, dockerSandboxBackend } from "@omega/agent-harness/agents";

const handle = await createOmegaAgent({ model: "vertex:gemini-3.5-flash", env: { GOOGLE_APPLICATION_CREDENTIALS: credsPath },
  workspaceRoot: "/Users/me/work/project", approval: myApproval,
  delegation: { subagents: [
    { name: "east-analyst", description: "Totals the east sales file", instructions: "Total the amount column. Answer TOTAL=<n>." },
    { name: "editor", description: "Edits drafts", instructions: "Edit only what you are asked.", tools: ["file_read", "workspace_edit"] }] },
  skills: { directories: ["/Users/me/skills"] },
  mcp: { servers: [{ name: "records", command: "/usr/local/bin/records-mcp", readOnlyTools: ["lookup"] }] },
  sandbox: { backend: dockerSandboxBackend({ image: "alpine:3.21" }), outputDir: "out" } });
```

- **Subagents** (`delegation`). The main agent gets `omega_delegate {agent, task}`. Each declared specialist is a registered agent run through core's own `app.run(agentId, ...)` path (not a command-running supervisor), in a context of its own: its own instructions, no parent history, todos, memory or stored outputs, and only the tools it declares. Those must be tools the main agent has (default `file_list`, `file_read`, `workspace_search`; never `omega_todo`, memory or `omega_expand`), so a specialist can never gain a tool, a shell, an MCP server or network the parent lacks; core refuses any other call and so does the pre-action authorizer. Its writes go through the same approval callback, which receives `{ agent, depth }`; protected paths stay refused. One budget covers the whole run: model calls (summaries included), planned tool calls and the deadline are shared; a specialist that exhausts the model-call or tool-call budget ends the whole run `budget_exhausted`, and the deadline ends it `timed_out`. The parent's cancel, close, stream return or deadline aborts every running specialist. `maxDepth` (default 1: specialists cannot delegate; at most 3), `maxConcurrent` per depth (default 2) and `maxDelegations` per run (default 8) bound it. `maxResultChars` (default 8000, at most 200000) is how much of a specialist's answer the parent gets back; a longer answer is cut there and the result says `truncatedForParent: true` with the full `outputChars`, for example `delegation: { subagents, maxResultChars: 20_000 }`. The stream carries `delegation` start/finish events and each specialist's own events wrapped as `child` events; `result.delegations` lists every outcome; `modelCalls`/`toolCalls` include specialists. A specialist write the parent never committed marks a named session `interrupted` like any write. Handoffs (transfer of control) stay refused. The main agent's id, `omega-agents-application`, cannot name a specialist.
- **Skills** (`skills: { directories, use? }`). Each `<directory>/<skill>/SKILL.md` with `name` and `description` front matter is loaded into core's `SkillRegistry`, bounded (32 skills, 16,000 characters each, 64,000 in total) and read link-free. Precedence: directories in the order given, first name wins; later duplicates are ignored. `use` selects the main agent's skills (default: all loaded); a specialist uses only the `skills` it declares. A skill adds instructions only: front-matter keys such as `allowed-tools` or `permissions` are ignored, and a skill never adds a tool, an approval or any permission.
- **MCP** (`mcp: { servers }`). Each server is a local stdio process (absolute `command`) started for each run with core's minimal environment plus explicit `env` grants (never the host's secrets) and stopped when the run settles, is canceled or its handle closes; if the host process is killed outright, a server that exits when its stdin closes (as the MCP stdio transport expects) stops then. Tools are imported with `importMcpTools` as `mcp_<server>_<tool>`, and the server's annotations are NOT trusted: only tools the host lists in `readOnlyTools` run without approval; every other call needs its own per-call approval. Results are bounded to 40,000 characters. MCP servers are host processes with the host user's access; they are not sandboxed.
- **Sandboxed shell** (`sandbox: { backend, outputDir }`). `sandbox_shell {command}` runs one `/bin/sh -c` command, every call approved, through an isolation backend only; there is no host fallback and no networked backend (`networkDisabled: true` is required). The command never sees the real workspace: a link-free snapshot of its visible files (no hidden, credential, receipt or configured credential files; no symlinks, hard links or special files; at most 2,000 files and 64 MB) is staged under `.omega/agents/sandbox/` and mounted read-only, and only `outputDir` is writable. Configured credential files are matched in the same path forms the file tools match (as given, through a linked parent directory or behind a link, and everything under a configured directory) and by the same file identity, including inside `outputDir`. `outputDir` is judged under its on-disk name: on a case-insensitive filesystem `OUT` names the folder `out`, and staging, omissions and copy-back use `out`, while the command still sees `/workspace/OUT`. A symlink in any component of `outputDir` refuses the call. After it exits, changed UTF-8 files under `outputDir` (at most 200, 256,000 bytes each) are copied back through the workspace's guarded writer; deletions are not mirrored, and a canceled command's outputs are discarded. `dockerSandboxBackend({ image })` runs a fresh container with `--network none`, `--read-only`, all capabilities dropped, no-new-privileges, pid/memory/CPU caps, `--init`, the host uid and only `HOME`/`LANG` set; cancel or timeout kills it by its `--cidfile` id, and the command is also bounded inside the container, so a killed host cannot leave it running past its limit. With Colima or Docker Desktop the workspace must be in a directory the runtime shares (your home directory); otherwise the call fails clearly. `hostedSandboxBackend(createE2BBackend(...))` (or Daytona) from `@omega/sandbox-hosted-provider` runs the snapshot in a remote sandbox that must have been created with its network blocked; there the snapshot is read-only by `chmod`, not by mount, and only `outputDir` is copied back.

#### Private specialist conversations

Delegates are fresh and stateless by default, even in a named parent session. To let a
specialist continue its own conversation, declare `persistence: "session"` on that
specialist and supply the host-owned `delegation.history` port. The harness keys every
load/save by `{ parentSessionId, specialist }`, using the parent's runtime session id,
not the child's fresh invocation id. It restores only that specialist's transcript,
never the parent's conversation, todos or memory. Specialists without this declaration
do not load or save history, even when a port is configured; their prompts and fresh
invocation behavior are unchanged.

For example, this host keeps child history **in process only** (not durable storage).
Use a separate store namespace per workspace/tenant; session ids must not alias
unrelated users of the host's store.

```ts
import type { Message } from "@omega/core";
import { createOmegaAgent, type OmegaAgentDelegationOptions } from "@omega/agent-harness/agents";

const rows = new Map<string, readonly Message[]>();
const keyOf = (key: { parentSessionId: string; specialist: string }) =>
  JSON.stringify([key.parentSessionId, key.specialist]);
const history: NonNullable<OmegaAgentDelegationOptions["history"]> = {
  maxExchanges: 8,
  maxBytes: 64_000,
  async load(key, signal) {
    signal.throwIfAborted();
    return rows.get(keyOf(key));
  },
  async save(key, messages, signal) {
    signal.throwIfAborted();
    rows.set(keyOf(key), structuredClone(messages));
  }
};
const handle = await createOmegaAgent({ provider, workspaceRoot, memory: false,
  delegation: { maxConcurrent: 1, maxDepth: 1, history, subagents: [
    { name: "analyst", description: "Analyzes supplied tasks", instructions: "Use your own conversation.", persistence: "session" }
  ] } });
await handle.run({ sessionId: "planning", task: "Ask the analyst to remember the synthetic color lilac." });
await handle.run({ sessionId: "planning", task: "Ask the analyst which synthetic color it remembers." });
await handle.close();
```

The port's `load(key, signal)` returns a transcript or `undefined` for a new child;
`save(key, messages, signal)` replaces that key's transcript. Reuse the same port/store
when reopening a handle to continue child conversations. An ephemeral parent has a
new session id per invocation, so its children do not continue across invocations.
The host owns persistence, deletion, tenant/workspace isolation and serialization
across processes. Changing a
specialist's instructions or tools does not migrate its stored history; the host must
discard incompatible history. Only specialist names, not this port's identity, are
pinned in the parent session's existing delegation feature record.

- **Serial, non-nested only.** A persistent specialist requires `maxConcurrent: 1`
  and `maxDepth: 1`; a missing history port, parallel configuration (including the
  ordinary default concurrency of two), or nested configuration is refused when the
  handle is created. Multiple delegation calls in one response queue behind the same
  slot: load, child run and save finish before the next child starts.
- **Bounded transcript.** Before both restore and save, the harness retains the newest
  suffix of whole user-started exchanges: at most `maxExchanges` (default 8, range
  1–64) and `maxBytes` (default 64,000, range 1,024–2,000,000) serialized UTF-8 JSON
  bytes. It drops older exchanges whole, retaining tool-call/result pairs rather than
  clipping messages. If the newest exchange alone exceeds the byte cap, the saved
  history is empty and the next call starts fresh. System/developer messages are
  omitted; current instructions are regenerated. Stored history remains conversation
  data, never authorization or system instructions. These bounds limit storage and
  restored history, not the current run's response size or provider context window.
- **Continuation, not checkpoints.** Only a resolved child run reaches save; a child
  failure or cancellation before that point does not save a transcript. Loads/saves
  share the parent's cancellation and deadline;
  the port must honor its signal before publishing a write. A load/save error fails
  that delegation (the parent may recover from the tool error), never silently falls
  back to stateless. A save can finish before the parent commits its own turn; parent
  and child histories are not one atomic transaction, and a host write already
  published cannot be rolled back. There are no crash checkpoints, replay, shared
  memory tools or automatic file-backed child storage in this feature.

### Durable approvals and the Studio observation surface (Phase 4)

`durableApprovals: true` (library only; part of the session identity, with the MCP `readOnlyTools` declarations) lets a named session wait for a decision without a process waiting on it. A write the main agent asks for, with no `approval` callback or one that returns `"suspend"`, suspends the run at that turn: the run returns `status: "suspended"` with `pendingApproval`, the stream emits a `suspended` event, and the session state is `suspended` with a decision record (`decision.json`) beside it. Every write of that turn still waiting is listed (an earlier one the callback answered in process keeps its answer), and none of them has run.

```ts
const handle = await createOmegaAgent({ model, workspaceRoot, durableApprovals: true });
const first = await handle.run({ task: "Write the report.", sessionId: "q3" });
// first.status === "suspended"; first.pendingApproval = { approvalId, turn, requests: [{ callId, toolName, arguments, reason }], ... }
// Later, in any process with the same configuration (model, tools, MCP servers, skills, instructions):
const next = await handle.run({ sessionId: "q3", resume: { approvalId: first.pendingApproval.approvalId, decisions: { [callId]: true } } });
```

- **Exactly the pending turn.** A resume needs one boolean per pending `callId`, nothing more or less, and the current `approvalId` (derived from the record's content, so an edited `decision.json` is refused as corrupt). It continues the exact suspended turn without another model call: `true` runs that call once, `false` shows the model a denial. Recorded answers (the resume's decisions and the callback's in-process ones) apply only to the calls of that turn, once each: after it is committed, every later call is a new request for the `approval` callback or a new suspension, even with the same id, tool and arguments (some providers number call ids by position). The system prompt is regenerated from the resuming handle and must equal the suspended one, or the resume is refused (`mismatch`); stored messages are data that must extend the committed conversation. A new task on a suspended session is refused (`suspended`).
- **Original limits and guardrails.** The resumed run uses the suspended run's `maxTurns`, `maxModelCalls`, `maxToolCalls`, `maxDurationMs` and `toolTimeoutMs` and continues its spending (model calls, tool calls, active time; time spent suspended does not count), and protects the suspended run's configured credential files as well as its own. Configured token/USD ceilings and prices also remain those of the suspended run; persisted aggregate spend is never reset by resume or reconciliation. The resuming handle's own limits apply to later runs.
- **Once.** The session claim lets one process resume at a time; another is refused (`busy`), and once a resume has started any effect of the turn the suspension is spent: a second resume of it is refused (`not_suspended`, or `interrupted` when an effect's outcome is unknown). A resume that fails or is canceled before core has claimed any effect of the turn (for example, an MCP server that does not start) puts the same suspension back; one canceled after core claimed a step but before its tool body ran leaves that step named `canceled before it ran`, and the session is `interrupted` until reconciled.
- **Effects are journaled, never silently replayed.** Durable runs pass core's effect journal (`OmegaRuntimeRunOptions.journal`, stored as `journal.json` for the turn in progress) and run through core's canonical controller with `pendingToolTurn`/`onToolApprovalPending`. A write-class or delegation call of the resumed turn that already succeeded is replayed from the journal, never run again (a finished delegation is not re-run); reads simply run again. A call that started and never recorded an outcome (its process was killed, or it failed) is never re-run: the session becomes `interrupted` and names each such effect (`<tool> <arguments> [<what is known>] step <id>`). `handle.reconcile({ sessionId, outcomes })` clears it only when every named effect is declared `applied`, `not_applied` or `unknown`; nothing is re-run, the session continues from the committed conversation, and `lastRun.status` is `reconciled`. The declarations are returned to the host, not stored.
- **Delegated approvals (default with delegation).** With `durableApprovals: true` and `delegation.subagents`, `delegatedApprovals` is `"suspend"` unless you set `"deny"` (the old behaviour: a specialist's write is denied without a callback). An idle session created before the default upgrades in place; a suspended or interrupted one is refused (`mismatch`) and resumes with `delegatedApprovals: "deny"`. The default suspends the outer named session when a specialist needs approval. `pendingApproval.agent` identifies the specialist and `requests` names its exact pending calls, not the parent's `omega_delegate` call. Resume the outer session with those call ids (approve or deny) just as above. The optional `decision.json` field `delegated: { version: 1, configDigest, checkpoints: [...] }` stores the delegation policy digest and outer-to-inner child continuation chain: specialist and child session ids, parent call id, task, pending transcript/turn, prompt digest and recorded answers. Old records without this field (or its optional `configDigest`) still load. Before the root executes a resumed turn, every child's prompt (including selected skills) is regenerated and checked; a mismatch fails the attempt while preserving the original suspension. Delegation policy is pinned only for the active continuation, not permanently to an idle session: later tasks may change run policy such as `maxDelegations`. Saved same-turn answers survive repeated suspensions, including successful writes replayed from the journal. Each child's stable journal step namespace preserves earlier and same-turn effects across process restart and keeps identical effects from different children distinct during reconciliation. The child continues first; its result then completes the parent's pending delegation. This serializes tool execution (effective `toolConcurrency: 1`) so there is one pending approval chain at a time; declared nested specialists remain supported. Delegations are prepared at core's approval checkpoint boundary; only the prepared result is delivered by the delegate tool body.
- **Session tool-call budget.** With `maxSessionToolCalls`, the delegate call reserves its slot when its specialist is prepared, before any specialist tool runs, so a specialist (or a nested one reusing the same call id) cannot spend the delegate's last slot. The delegate is charged once, at its physical start; a reservation is never persisted, so a run that suspends before that start does not charge the delegate twice on resume.
- **Limits of the feature.** With `delegatedApprovals: "deny"`, or without delegation, only the main agent's requests suspend: a delegated specialist's approval uses the callback or is denied. An explicit ephemeral run denies writes without a callback. A run killed in the middle of a turn is never resumed or replayed from its middle; only a suspension at a pending approval is resumable, so a process killed while an in-process approval callback is still waiting leaves an `interrupted` session, not a resumable one. A crash between a turn's commit and the journal reset names that turn's effects as not in the conversation although they are (fail closed). The journal is crash-safe (temp file, fsync, rename), one file per session.

**Studio surface.** For a UI such as Omega Studio, `observeOmegaAgent(handle, input)` yields `omega-agents-observation/v1` envelopes for one invocation (a task or a resume): `{ protocol, streamId, seq, id, at, sessionId, agentPath, delegationCallId?, kind, data }`, one per actual handle event, in order, with gap-free `seq` and `id = streamId:seq`. Kinds: `run.started`, `run.resumed`, `model`, `tool.started`, `tool.finished` (`replayed` when the journal answered it), `approval.requested` (`agent`, and `decided` when a resume already holds the answer), `todo.updated`, `turn.committed`, `context`, `memory`, `delegation.started`, `delegation.finished`, `run.suspended` (with `pendingApproval`), `run.budget` (the structured budget stop), `run.finished` (the result without its trace). A specialist's events carry its `agentPath` and the `delegationCallId` of the delegation that started it. Payloads are plain JSON with strings cut at 4,000 characters; `assertOmegaAgentObservation` checks an envelope. `observationMapper()` maps events from `handle.stream` yourself. `readOmegaAgentSession(workspaceRoot, sessionId)` and `listOmegaAgentSessions(workspaceRoot)` return `omega-agents-session-snapshot/v1` views (execution state, pending approval, the effects `reconcile` expects, the committed transcript and todos, and whether the claim holder process is alive) without taking a claim, a lock or writing anything. Approving from a UI is `handle.run`/`observeOmegaAgent` with `resume`; a duplicate is refused with `OmegaAgentSessionError` (`busy` or `not_suspended`). Omega Studio opens a handle through the `@omega/studio-adapter-omega-agents` adapter: `omegaAgentEntry({ id, name, create })` plus an `omega.studio.json` entry `{ id, kind: "omega-agent", module, export }`. In Studio, a delegated specialist's guarded call suspends like the main agent's, and the decision names the specialist; a native handoff target's guarded call is not suspended, and without an approval callback returning `true` it is refused.

**Budget stops.** When a call, token, USD, required provider capability or time limit ends a run, the `budget` event and result carry `budget: { dimension, limit, used, reason?, committed, completedWrites, uncertainWrites, continuation }`: the committed session boundary (revision and messages), the writes that returned success, the writes that started without a successful result (effect unknown, never reported as done), and an actionable continuation hint (the CLI prints it). Call/token/USD/capability limits report `status: "budget_exhausted"`, with `result.spend` when a token/USD ceiling is configured; the deadline keeps its existing `status: "timed_out"` with `budget.dimension: "time"`.

Outside the sandboxed shell's backend, nothing here is OS/process isolation. Injected providers, approval callbacks, trace sinks, skill directories and MCP servers are trusted host configuration. Keep the workspace exclusive to the application while running: path checks are not an OS defense against hostile concurrent filesystem replacement. Cancellation prevents further work but cannot roll back a filesystem operation already in progress, kill arbitrary JavaScript that ignores its signal, or interrupt synchronous host code. Trace retention and event buffering are bounded; a slow stream consumer that exceeds 512 queued events fails the invocation instead of silently dropping events. No paid-provider competence or complete repository/CLI suite claim is made by the keyless acceptance tests.

### Workspace search regex subset

Host-opted-in workspace retrieval v2 (`workspaceSearchTool({ enabled: true })`) searches
in-process without starting a Worker. Literal search, including case folding, context,
pagination and the existing file/byte/entry/result caps, is unchanged. Regex queries
are limited to 500 UTF-16 code units and support single-character atoms, classes,
dot, ordinary character escapes, anchors, word boundaries, and unquantified groups
and alternation. Quantifiers apply only to single-character atoms: at most one
`*`, `+` or `{m,}` in the entire query; `?`, `{m}` and `{m,n}` have bounds at most 32
(and `m` in `{m,}` is also at most 32). Backreferences, lookarounds, quantified
groups, octal/identity/property/code-point escapes and unsupported constructs are
refused before workspace I/O with `UnsafeSearchRegexError`, code
`UNSAFE_SEARCH_REGEX`: “regex not in the safe subset; use literal or a simpler pattern”.

Admitted patterns use bounded position-set evaluation, not native whole-pattern
backtracking. Regex lines longer than 4096 UTF-16 code units are skipped and leave
`status: "partial"` / `truncated: true`, including on subsequent cursor pages; they
are not silently counted as no-matches. Literal search does not acquire that line
limit. Deadline and abort checks run between lines; periodic event-loop yields let
asynchronous cancellation arrive. A deadline stop retains the next unscanned line
in `nextCursor`, which is passed back as the next request's `cursor`.

## What's honest here (and stays that way)

- A pass is only ever a verifier's verdict (reward files, executed tests, exact matches) — the
  agent's own claim of success is never scored.
- Cost is reported only when a price model priced it; unknown cost is `null` + a caveat, never `0`.
- Infra problems (missing docker, prepare crashes, grader bugs) are **excluded** from agent stats
  and attribution — they're reported as skips, not failures.
- Bundled coding/toolcall sample sets are labeled "smoke sets", never as public-benchmark scores;
  real corpora load via `--dataset <jsonl>`.

## Layout

```
src/agent/    the composed agent: contract (pure), profiles, provider, toolkit, component wiring,
              governance, trace, create-harness-agent (composition root), society
src/bench/    types (BenchAdapter), registry (benchlm.ai curation), runner, normalize
              (→ @omega/bench WorkTaskRecord), score, failure-patterns, report
src/bench/adapters/   smoke · tb2 · coding · toolcall  (one folder per bench)
src/cli.ts    agent-harness run | bench list|run|report
docs/ADOPTION.md      TUI + managed-server swap points (the follow-up packet)
```

## How results are scored

- A pass is always a verifier's verdict (reward files, executed tests, exact matches). The agent's own
  claim of success is never scored.
- Cost is reported only when a price model priced it. An unknown cost is `null` with a note, never `0`.
- Infrastructure problems (Docker missing, a task that fails to prepare, a grader bug) are left out of
  the agent's results and reported as skips, not failures.
- The bundled coding and tool-call sample sets are labeled smoke sets, never public benchmark scores.
  Load a full dataset with `--dataset <jsonl>`.

## Attempts (K parallel attempts, default 1)

`agent-harness run "<goal>" --workdir <dir> --attempts <k> --attempts-budget-usd <x> [--attempts-budget-sec <s>]` runs `k` attempts (1 to 8) together on private copies of the workdir and keeps the one whose own check passes. With `--deadline-sec` the wall-clock limit defaults to that deadline and `--attempts-budget-sec` may only lower it; without a deadline it is required. `--attempts 1` alone is the ordinary run; `--attempts 1 --attempts-budget-usd <x>` runs one attempt in the real workdir, stopped at that total.

The `run` usage line gives the whole option: `[--attempts k --attempts-budget-usd x [--attempts-budget-sec s] [--attempts-seed-base n] [--attempts-grader-path /abs]...]`. `--attempts-seed-base n` gives attempt j the seed n + j (a provider that honors a request seed then samples reproducibly); `--attempts-grader-path` (repeatable) names grader locations the attempts selector must find absent: for isolated attempts it replaces the defaults (`/tests`, `/solution`), and with `--swarm` it adds to them, so the defaults stay checked. Both need `--attempts` or `--swarm`; with `--attempts 1` and no budget the seed applies to the one plain run. `--attempts-seed-base` expects a whole number, 0 or more, that stays a safe integer for every attempt; `--attempts-grader-path` expects an absolute, normalized path (no ".", ".." or doubled slash).

The SDK helper is `runAttempts(factory, task, { attempts, budgetUsd, budgetMs })`, exported from the package root; `agent-harness run` calls it. The agent-harness CLI and the Harbor entry use the same runner. `factory` receives `{ index, signal, traceSinks, wrapProvider }` and returns a handle: build each attempt's agent with `createHarnessAgent({ provider: context.wrapProvider(provider), traceSinks: context.traceSinks })`. `resolveAttemptsBudget` checks the option values and throws `AttemptsUsageError`.

The attempts start together under one wall-clock limit and a shared dollar stop threshold. The runner checks the threshold against settled spend, but calls admitted in parallel can exceed it; if reservations are still open, `usage.costUsd` is a lower bound.

Selection re-runs only the commands the attempt itself ran as checks, inside its copy, and does not read a grader location or anything outside the copy. An own-check approval scan must fit in the check phase; reaching its deadline preserves zero-exit credit but does not award a pass. Apply validation uses the full run budget, including the reserve for apply. The scans check deadlines between synchronous filesystem operations, which they cannot interrupt. It starts no check after the run's abort signal (`task.signal`) fires. After that signal, only a copy with a passing own check or an approved promotion can be applied. A refusal caused by host cancellation reports one `attempts.apply_skipped`. Side effects outside a copy (installed packages, services, files at absolute paths) are shared.

A workdir given as a symbolic link is resolved to its real directory: that directory supplies the initial snapshot and receives the kept attempt's changes. Both private-copy modes use that one snapshot; taking it from the real workdir is not atomic. Before starting workers, the runner checks inherited link targets against the physical workdir, following link components before resolving `..`. It compares filesystem identity (device and inode), so alternate spellings on case-insensitive or Unicode-normalizing filesystems and a second mount with matching device and inode, such as a bind mount, are classified like the physical path. A second view with its own device number, such as a FUSE, NFS, 9p or virtiofs mount of the workdir, is classified as another directory. A target reached through another name for a workdir directory, or a hard link to a workdir file, counts as inside the workdir. Retained link text resolves on the copy's filesystem: in a case-sensitive scratch directory, a simple relative link whose spelling differs in case from the stored name does not resolve. A verified target at the workdir root or one of its ancestors causes setup to fail with `AttemptsUsageError`. When a target lookup finds a missing entry, the runner follows a bounded chain of dangling final links across the workdir boundary and classifies the target by the final missing location if its physical parent resolves. A missing leaf is unverifiable if the original text or the text of a followed hop in that chain has a trailing separator. For a verified target classified as inside the workdir, the runner keeps the original text only if it is relative, has no `..` after a name, does not climb above the copy root, has a physical target path lexically inside the workdir, and every intermediate written prefix resolves inside the workdir. It rebases other spellings into the copy, preserving the final hop if the named entry is inside the workdir after resolving its parent directory. For a verified outside target other than an ancestor, relative links are rewritten to the absolute physical target and absolute links retain their text, except that a link reaching a missing outside leaf through a dangling final-link chain is checked like an unverifiable target. For relative text with an unverifiable target, the runner requires the same relative path shape and refuses the link if any intermediate written prefix resolves outside the workdir; a prefix that cannot be resolved does not by itself cause refusal. For absolute text with an unverifiable target or a dangling final-link chain to a missing outside leaf, the runner rebases the shortest written prefix that resolves inside the workdir to its copy-local location and appends the suffix. It refuses `..` after that prefix or after the first prefix that cannot be resolved. If no prefix qualifies and setup does not refuse the link, the absolute text is kept. A rewrite keeps a trailing separator from the original link text. The real workdir keeps its original link text unless the kept attempt changed it. A rewritten tracked link appears modified in Git. Copy isolation is not a process sandbox: the runner follows links it encounters while resolving inherited links at setup, but it does not scan outside directories for backlinks. Outside directories can change after setup, and workers can create or restore links and access absolute paths. Use a trusted scratch directory and process isolation when workers must not be able to access other files.

The runner stages replacement links inside scratch and checks that the destination's directory chain still names the pinned directories before writing. If a link needs rewriting but directory descriptor paths are not traversable, as on some non-Linux platforms, setup fails with `AttemptsUsageError` before starting workers. The checks and writes are separate filesystem operations: a process running as the same user can still interfere by renaming directories. Use a trusted parent for scratch.

Before planning and again before writing, the runner checks that the resolved workdir path still names a directory with the original device and inode. If it cannot verify that identity, it refuses apply with `attempts_integrity_refused` and an `attempts.apply_skipped` event with count 1. The identity check and writes are separate filesystem operations. When applying a new or changed link whose absolute text names a path in the kept copy, the runner rebases the link to the corresponding real workdir path without following link hops. Other link text is applied as written.

Among the attempts that finished (or, when none did, the ones stopped by a limit), the kept attempt is the lowest-index one whose re-run checks all exit 0 (at least one ran and none was refused); otherwise the one with the most re-run checks exiting 0, then a completed one, then the lowest index. When none of them completed or changed a file, the workdir is left as it was. A read or search failure during the write-free preflight rejects that copy; ordinary selection can try another copy when the rejected copy was not verified. For a verified copy, the runner compares the entire apply capture to the state approved by the own check or reviewer. It retains up to 256 MiB of changed file contents in memory and applies those captured bytes and metadata. A verified copy that fails validation is refused without a substitute. If the full run deadline expires before writes start, the runner refuses the apply for either a verified copy or an unverified fallback. It emits `attempts.apply_skipped` with a count of 1. After writes start, the deadline does not interrupt the apply. A refusal for integrity returns a `failed` task result with `failureCode: "attempts_integrity_refused"`, retaining the receipt and aggregate spend. Apply of an unverified fallback can reopen sources after removing targets.

Write-free preflight plans additions, changes to contents, link targets or modes, and deletions against the recorded baseline. If preflight detects any blocked entries, the runner writes none of the plan and reports the number of blocked entries in `attempts.apply_skipped`. A socket, FIFO or device in the kept copy blocks apply, including one inside a directory the copy added. Preflight also blocks special real targets, occupied targets absent from the baseline, changes without the required write or search access, and attempts to clear directories that contain special entries or entries absent from the baseline. On platforms with user IDs, the runner must be root or own an existing directory to change its mode, including the workdir root. A root mode change blocked by this ownership check counts as one entry in `attempts.apply_skipped` and the plan writes nothing. A non-root runner also cannot remove another user's entry from a sticky directory it does not own. A copy-local absolute link keeps its text after the copy-root prefix, including `..` components and a trailing separator. If a target absent from the baseline appears after preflight, the write loop skips that step without clearing the target. If a baseline directory is still a directory in the kept copy but another kind of entry in the real tree, it counts as one blocked step for the subtree. When apply needs to recreate a missing baseline directory, it creates it with owner-only permissions (`0700`) and sets the kept copy's mode after its inner changes, even if that mode matches the baseline. Apply sets a planned mode change on an existing directory, including the workdir root, after the changes inside it. It sets the mode first if the new mode grants owner write and search permission and the runner lacks write or search access to that directory. Removing an empty, readable directory requires write and search access to its parent, not write access to the directory itself.

Preflight does not guarantee that writes will succeed. The write loop counts a filesystem error or other write-time blocker as a skipped step in `attempts.apply_skipped` and does not roll back writes that already landed. If apply made writes but skipped one or more steps, the result is `failed` with `failureCode: "attempts_partially_applied"`. If the kept copy had planned changes and apply made no writes, the result is `failed` with `failureCode: "attempts_not_applied"`. A host abort with no writes reports `canceled` with `failureCode: "aborted"`, including for an empty plan, unless integrity validation refused the apply. An empty plan without an abort or refusal preserves the kept attempt's result. These outcomes retain the attempt receipt. Scratch cleanup opens read-only directories it can verify (a Go module cache, for example) for removal, using directory handles when changing permissions.

The attempts' changes are measured against a pristine snapshot of the workdir taken before they start. The runner records its digest after clearing write bits. The digest covers entry types, file contents (SHA-256), link targets and live file and directory mode bits, including write bits and the root's mode. The runner checks the digest before and after reading a swarm critic's change set, before and after the promotion re-read, and before fallback checks and final selection. Each scan is limited to 131,072 entries (including the root), 128 levels below the root, 256 MiB per file and 1 GiB of file contents in total. The runner checks for a two-second scan timeout or the end of the run budget between filesystem operations; it rejects an incomplete digest rather than comparing a partial one. A larger run budget does not raise the per-scan limits. Copies can be staged before initial validation fails without starting workers. The apply step is planned against the recorded digest, not the live snapshot, so a write into the snapshot after the last check does not change what is applied, and `attempts.workdir_touched` compares the real workdir with the recorded digest too. A background process that changes the snapshot while a critic reads its change set and restores it before the next check can hide an edit from that critic. If the snapshot cannot be verified, the runner aborts active workers and verification, stops waiting for workers that ignore the signal, and does not count those stops as budget stops or promotions. It applies no attempt, records no selection or promotion (`selected=-1`), and reports `failed` for a swarm copy that had passed its critic or lost a tie to the revoked promotion (`stoppedByPromotion` still counts copies already stopped by that promotion). It emits `attempts.pristine_changed` with the number of differing entries, or a sentinel count of 1 if a scan limit or read error prevented computing a digest, and sets `pristineChanged: true` in the `attempts` block. The SDK result has failure code `attempts_integrity_refused`; the error message names the cap if the scan reached one and contains no workdir paths. The CLI surfaces the failure, and Harbor carries it in `errorClass` and `errorMessage`. `agent-harness run` then prints one stderr line with the counts, `[agent-harness] attempts run=<n> selected=<i> passedOwnCheck=<n> budgetStops=<n>`, where `selected` is the zero-based index of the selected candidate, even if its plan was refused or made no writes, or -1 if no candidate was selected.

### Swarm: promote the first verified copy

```sh
agent-harness run "Update the parser" --workdir ./project --swarm --attempts 4 --attempts-budget-usd 1 --attempts-budget-sec 120
```

`--swarm` uses four attempts by default. Each gets a private copy of one snapshot, even with `--attempts 1`. The copies share the dollar and wall-clock limits. Keep the same budget and goal to compare a plain run, `--attempts K` in isolation, and `--attempts K --swarm`. Copy isolation is not a process sandbox: use an isolated host with grader data absent. The pristine snapshot that changes are measured against sits next to the copies with its write bits cleared, which stops a stray write through `../pristine` by a task that is not root. Mode bits do not stop root or a task that makes the snapshot writable. The digest (see [Attempts](#attempts-k-parallel-attempts-default-1)) refuses apply and promotion if the snapshot differs at a check.

Swarm agents can post `environment_fact`, `failed_approach`, and `partial_result` entries to a bounded, in-memory board for the run. Peer posts are untrusted data. Agents can filter by kind and elapsed time, and see peer status and the last accepted post. One `swarm_read` call returns a page of 16 entries by default (`limit` up to 32) and at most 32 KiB of post text; a later page starts at the returned `nextOffset` (passed as `offset`), which is `null` on the last page. The board accepts up to 256 posts per run, 64 per attempt (with more than four attempts, an equal share of 256: 51 each at five, 32 each at eight), and 2,048 UTF-8 bytes per post. It refuses grader references, secret-shaped text (checked as written and after folding compatibility forms, removing invisible characters and controls, and decoding up to eight layers of percent escapes) and oversized posts. A grader reference is a path at or below `/tests`, `/solution` or a configured grader path. Before matching, the board folds compatibility forms, removes format characters, default-ignorable marks and control characters other than whitespace, decodes percent-encoding up to eight times (so `%252F` reads as `/`) and maps a fixed list of slash and backslash look-alikes to `/`; it matches again with `*`, `~`, quotes and backticks removed (`/**tests**`). Configured grader paths are folded the same way. A path wrapped in markup, quotes, brackets or `@`, touching an emphasized label at a token boundary, or attached to a single-letter option, a recognized multi-letter single-dash option, or a named double-dash option (`-I/tests`, `-isystem/tests`, `-iframework/tests`, `--name/tests`), or glued to a word by a dash, an arrow or `*` (`grader—/tests`), counts as a reference; a path that continues a name or a project path (`src/tests`, a name ending in `+`, `~`, `#`, `_` or a combining mark such as `c++/tests`, `x~/tests`, `foo_/tests`, or a whole `*` or `**` segment after a project path such as `packages/*/tests` and `src/**/tests`) does not. The board also checks rooted globs with `*`, `?` or literal character choices (such as `/tes*`, `/t?sts` and `/t[eE]sts`) and normalized parent-relative references such as `../tests`. Simple relative directory globs such as `**/tests` and `*/tests/*` are accepted. The filter reads text only: a look-alike outside its list or another encoding can get past it, so keep grader data off the host. The board is discarded after the run.

The credential filter checks the original post first. If that check finds nothing, it checks the folded text only if folding changed the post. The separate checks preserve token boundaries in the original and detect credentials rejoined by folding.

```ts
const { result, attempts } = await runAttempts(
  (ctx) => createHarnessAgent({
    profile, provider: ctx.wrapProvider(provider), traceSinks: ctx.traceSinks,
    ...(ctx.swarm ? { extraTools: ctx.swarm.tools } : {}),
  }),
  { taskId: "parser", goal: "Update the parser", workdir },
  { swarm: true, budgetUsd: 1, budgetMs: 120_000 },
);
```

By default (`swarm: true` or `swarm: { critic: "own-check" }`), completion starts the copy's own checks. These checks make no model call, so the dollar limit does not stop them (after a dollar stop they end at their own time bound); the wall-clock limit, the run's abort and a promotion do. A check run cut by one of those stops does not pass, and the checks it finished before the cut keep their exit-0 count for the selector. The selector does not run a copy's checks again once they started, cut or not, because a check can have side effects in the copy that is applied; a check that reaches its time bound counts as failing. When no copy is promoted, the selector runs only the checks of a finished copy whose checks did not start, within the wall-clock limit, when no snapshot change was detected and no grader path is present. A copy whose own checks pass after the dollar limit is reached is not promoted: it reports `passed-critic` and the selector can keep it. To use the independent reviewer instead, add `--swarm-critic review` to the `--swarm` command above, or call:

```ts
await runAttempts(factory, task, {
  swarm: { critic: "review" }, budgetUsd: 1, budgetMs: 120_000,
});
```

Review mode requires each attempt factory handle to supply `createCriticAgent`. Bind that reviewer to the attempt's metered provider (`ctx.wrapProvider(provider)`) and use the critic's sandbox, trace sinks and limits, as in [Independent critic](#independent-critic). Hosts composing the hook directly can use the exported `swarmCriticFromReview({ workdir, ...criticOptions })`, where `criticOptions` supplies the `CriticOptions` and `workdir` is the attempt's private copy, not the original project. The reviewer gets a bounded diff and snapshot-relative changed files with grader paths excluded. Its probes use a disposable copy with grader paths masked or a read-only change view.

Only a `pass` review with an empty failure list and a valid promotion recheck can promote a copy and report `passed-critic`. A `fail`, `skipped` or `inconclusive` review does not promote it. A dollar stop that interrupts only the reviewer reports `failed` verification; its completed worker can still be selected. For a reviewed attempt, `attempts.swarm.perAttempt` reports `criticMode` (execution mode), `criticTurns`, `criticTokens` and `criticMs` (elapsed review time in milliseconds).

To substitute a trusted host check, set `critic: async (instruction, changes) => ({ pass, failures })`. The callback receives only the goal string and snapshot-relative text changes (`path`, `before`, `after`; `null` denotes an absent file). It receives no workspace or tool handle. If the edit cannot be represented in full (for example, a binary, directory or link change, or an edit over the 1 MiB payload cap), that attempt cannot promote through a custom check. Reading the change set also stops at scan limits that count content the attempt did not edit as well: a file over 8 MiB, 64 MiB read in all, or more than 16,384 entries across the snapshot and the copy (about 8,000 per tree). Such an attempt gets no critic check; the run reports it with an `attempts.critic_size_limit` or `attempts.critic_entry_limit` event (counting the attempts) and `criticDisabled: "size_limit" | "entry_limit"` on its `attempts.swarm.perAttempt` row. The same limits apply to the independent reviewer. The ordinary selector can choose it as a fallback without a passing critic. A passing verdict with an empty failure list can promote a validated copy and signal the other running attempts to stop. A copy whose approved edit changes before the promotion decision or at the apply recheck reports `changed-after-critic` and is not applied. When the pristine snapshot changed, a copy that would report `passed-critic` or `changed-after-critic` reports `failed`. Simultaneous passes favor the lower attempt index. If no copy passes before the limit, the isolated selector chooses the result.

`attempts.swarm` records the promoted index (`-1` means no promotion), elapsed promotion time, stop and check counts, board totals by kind, and status, spend, elapsed time and post count per attempt. The status is one of `running`, `passed-critic`, `tie-lost`, `changed-after-critic`, `stopped` and `failed`. A copy that passed in the same decision window as the promoted copy and lost the tie has status `tie-lost`; it is not counted in `stoppedByPromotion`. It excludes board text, file content and critic messages. The CLI prints this receipt on stderr.
