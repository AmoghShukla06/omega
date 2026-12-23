# The governed runtime
<!-- page: type=concept status=ready -->

The governed runtime is the runtime that `defineHarness(config).start()` boots: a process table, a memory event log, an artifact store, verifiers and a promotion ledger, composed so that an agent's work is run, charged, checked and recorded in one place.

```mermaid title="An agent process in the governed runtime"
flowchart TD
  A["defineAgentProcess, then start()"] --> starting
  starting --> running
  running -.->|"pause, and back"| P["paused or hibernating"]
  running --> E{"How main ends"}
  E -->|returns| stopped
  E -->|budget| killed
  E -->|throws| failed
  running -.->|ctx.verify| R["Receipt from the command oracle"]
  R -.-> D["Promotion decision in the ledger"]
  class stopped,D ok
  class killed,failed warn
  class P muted
```

## When to use

- **Work runs unattended and must be accounted for:** what ran, what it spent, what checked it. See [How it works](#how-it-works) and [Governed processes](../orchestration/governed-processes.md).
- **A result counts only once a check the agent did not run has passed:** see [Receipts and evidence](receipts-and-evidence.md) and the [Proof receipts and promotion ledger](../../../examples/cookbook/59-proof-receipts-and-promotion-ledger/README.md) recipe.
- **A process must be killed when it breaks its budget:** see [Budgets](../orchestration/governed-processes.md#budgets).

## When not to use

- **A request and an answer:** use [`runAgent`](../components/agents.md). A harness adds a root directory, a lock and a sandbox.
- **The work must resume where it stopped:** the runtime does not resume an agent process. Use a [workflow](../orchestration/workflows-execution.md#checkpoints-retry-and-resume).

## Why it exists

A model-and-tools loop runs whatever the model asks for and returns whatever it says. That is enough for a request and an answer. It is not enough for work that runs unattended and has to be accounted for afterwards: what ran, what it spent, whether something other than the agent checked the result, and who allowed each privileged action.

The governed runtime makes those records part of the runtime instead of part of each agent's code. The source calls it the Harness OS, and the `@omega/core/harness-os-*` subpaths and `defineHarness` keep that name. These docs say "the governed runtime", and "the harness" for the handle you get back.

## How it works

`defineHarness(config).start()` composes the runtime's parts and returns a handle. Each part keeps one kind of state:

| Part | What it keeps | On disk under `rootDir` |
| --- | --- | --- |
| Process table (`handle.os.processes`) | Every agent process: status, budget, spend and an ordered event list | `process/kernel.snapshot.json` |
| Memory event log (`handle.os.memory`) | Append-only, hash-chained memory events | `memory/events.jsonl` |
| Artifact store (`handle.os.artifacts`) | Files addressed by their SHA-256 | `artifacts/` |
| Reality harness (`handle.os.reality`) | The oracles that check results; a strong command oracle is registered at boot | none |
| Promotion ledger (`handle.os.promotion`) | Every promotion decision, hash-chained | `promotion/decisions.jsonl` |
| Work queue (`handle.os.workQueue`) | Queued, leased and finished work items | `queue/work.jsonl` |

With `rootDir`, each part writes its state as it changes, and the next boot on that path reads it back. Without it, everything is in memory and the artifact store is absent.

**Processes.** `harness.defineAgentProcess({ name, budget, main })` defines an agent as one function. `start()` adds a row to the process table (`starting`), starts it (`running`), creates a sandbox workspace and calls `main(ctx)`. When `main` returns, the process is `stopped`; when it throws, `failed`. A status changes only along an edge of a fixed lifecycle table. The end states have no way out, and an illegal move throws.

**Budgets.** `ctx.recordSpend({ costUsd, tokens })` charges the process. The kernel checks the budget at that call. By default a breach kills the process, and that call throws `budget_exceeded` in `main`.

**Verification.** `ctx.verify(command)` runs a command through the command oracle. The exit code becomes a receipt from an independent verifier, and the harness records a promotion decision for it. The agent asks for the check; the harness decides what the result is worth ([Receipts and evidence](receipts-and-evidence.md)).

**Capabilities and syscalls.** A tool declares what it touches in `annotations.permissions`: a surface such as `filesystem`, and grants such as `read` or `write`. A syscall table (`createSyscallTable`) treats each call of such a tool as a syscall. It admits the call only when the caller's capabilities cover every declared grant, and writes every decision, allow and deny, to a hash-chained audit ledger (`OmegaAuditLogStore`). A denied tool does not run; the model gets a blocked result it can read.

The syscall check is off by default. Pass both `syscallTable` and `syscallPrincipal` to `runAgent` or `createOmega` to turn it on; the managed agent loop and the benchmark agent build a table only when configured to.

### Run it

Two processes: one writes and verifies a file; one charges $0.02 a page against a $0.05 budget:

<!-- include: examples/docs/concepts/b/governed-runtime.ts#L4-L52 -->
```ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness, type AgentProcessResult } from "@omega/core";

const node = process.execPath;
const WRITE = "require('fs').writeFileSync('notes.txt', 'All systems normal')";
const CHECK = "process.exit(require('fs').existsSync('notes.txt') ? 0 : 1)";

function statusPath(run: AgentProcessResult): string {
  const moves = run.record.events.filter((event) => event.toStatus !== undefined);
  return moves.map((event) => event.toStatus).join(" -> ");
}

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-harness-"));
  const harness = await defineHarness({ name: "ops-desk", rootDir, sandbox: "local" }).start(); // (1)
  try {
    const writer = harness.defineAgentProcess({
      name: "note-writer",
      budget: { maxCostUsd: 0.1 },
      main: async (ctx) => {
        await ctx.exec({ command: node, args: ["-e", WRITE] }); // (2)
        ctx.recordSpend({ costUsd: 0.02 });
        return ctx.verify([node, "-e", CHECK]); // (3)
      }
    });
    const scanner = harness.defineAgentProcess({
      name: "page-scanner",
      budget: { maxCostUsd: 0.05 },
      main: async (ctx) => {
        for (let page = 1; page <= 5; page += 1) ctx.recordSpend({ costUsd: 0.02 }); // (4)
      }
    });

    const written = await writer.start();
    const scanned = await scanner.start();
    console.log(`note-writer: ${statusPath(written)}`);
    const [receipt, decision] = [written.receipts[0], written.promotions[0]];
    console.log(`  receipt ${receipt?.status}, decision ${decision?.decision}`);
    console.log(`page-scanner: ${statusPath(scanned)} (${scanned.record.endReasonCategory})`);
    const table = harness.os.processes.listProcesses(); // (5)
    console.log(`process table: ${table.map((p) => `${p.identity.role}=${p.status}`).join(", ")}`);
    return { written, scanned, table };
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Boot the runtime on a directory, so its state is kept in files.
2. `ctx.exec` runs a command in the process's own sandbox workspace.
3. The command oracle runs the check. Its exit code is the receipt's verdict, and the harness promotes the result.
4. The third charge takes the spend to $0.06, so that call throws and the process is killed.
5. The process table keeps both rows after both runs have finished.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/b/governed-runtime.ts -->
```text
note-writer: starting -> running -> stopped
  receipt passed, decision promote
page-scanner: starting -> running -> killed (budget)
process table: note-writer=stopped, page-scanner=killed
```

<details><summary>Source</summary>

The composition root and its persisted paths: `packages/core/src/harness-os/runtime/create-harness-os.ts:1-13`, `packages/core/src/harness-os/runtime/create-harness-os.ts:418`, `packages/core/src/harness-os/runtime/create-harness-os.ts:443`, `packages/core/src/harness-os/runtime/create-harness-os.ts:465`, `packages/core/src/harness-os/runtime/create-harness-os.ts:493`, `packages/core/src/harness-os/runtime/create-harness-os.ts:681`. The handle's parts: `packages/core/src/harness-os/runtime/types.ts:458-473` and `packages/core/src/harness-os/runtime/types.ts:537-538`. Their formats: `packages/memory/src/event-log/event-log.ts:1-4`, `packages/core/src/harness-os/runtime/promotion-ledger.ts:11-21`, `packages/core/src/harness-os/artifact/hashing-paths.ts:1-8`. The lifecycle table: `packages/core/src/harness-os/process/lifecycle.ts:11-36`. What `start()` does, and the security remarks: `packages/core/src/harness-os/sdk/types.ts:656-673`. Budget kill by default: `packages/core/src/harness-os/sdk/types.ts:56-69`. The syscall table: `packages/core/src/harness-os/syscall/table.ts:1-27`; the runtime option: `packages/core/src/runtime.ts:1936-1948`; where the tool loop calls it, before the tool runs: `packages/core/src/runtime.ts:7850-7860`. The managed loop and the benchmark agent build one only when configured: `packages/core/src/harness-os/managed/agent-loop/executor.ts:2295-2302`, `packages/agent-harness/src/agent/governance.ts:95-108`.

</details>

### Words you will meet

| Word | What it names here |
| --- | --- |
| Kernel | One of the runtime's stateful parts, such as the process kernel behind the process table |
| Plane | A part the runtime can switch on or off and report on: `processes`, `memory`, `artifacts`, `realtime`, `promotions`. All are on by default |
| Oracle | A verifier that produces receipts. The command oracle runs a command and reads its exit code |
| Receipt | A verifier's recorded verdict on one subject (`GroundTruthReceipt`) |
| Promotion decision | The recorded verdict on whether to trust a subject, appended to the promotion ledger |
| Capability, syscall | A surface-and-grant pair a principal holds; a privileged tool call checked against those pairs |
| Organ | A task-lifecycle hook that `runVerifiedTaskTree` calls to observe, advise or gate a task tree |

<details><summary>Source</summary>

Planes and their defaults: `packages/core/src/harness-os/runtime/types.ts:53` and `packages/core/src/harness-os/runtime/types.ts:93-109`. The organ hook contract and its modes: `packages/core/src/task-tree-lifecycle.ts:4-18`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Cost and token limits are checked only when `main` calls `ctx.recordSpend`. `maxWallMs` is also enforced by a timer that kills the process and aborts `ctx.signal`. A stop on the process table aborts it too. A `main` that ignores the signal keeps running in the background, stopping when its next governed call is refused, though its commands are terminated (a sandbox run by a provider only stops waiting for them).
> - `main` runs in the host process with the host's privileges. `ctx.exec`, `ctx.artifacts.store` and the command of `ctx.verify` go through the sandbox provider.
> - A process whose host dies is not resumed. The next boot finds its row still `running`, with the spend and memory it wrote.
> - The syscall table sees only what a tool declares. A tool with no `annotations.permissions` is allowed and, by default, not recorded.
> - Storing an artifact needs `rootDir`; without it the call fails with `artifacts_unavailable`.

<details><summary>Source</summary>

`packages/core/src/harness-os/sdk/types.ts:59-67`, `packages/core/src/harness-os/sdk/types.ts:638-640`, `packages/core/src/harness-os/syscall/table.ts:7-15`, `packages/core/src/harness-os/sdk/internal.ts:182-191`. The crashed-host case is pinned by `examples/cookbook/44-crash-recovering-governed-process/index.test.mjs:55-67`.

</details>

## Where you meet it

- [Governed processes](../orchestration/governed-processes.md): every harness and process option, governed tools, memory views and graduation.
- [Receipts and evidence](receipts-and-evidence.md): what a receipt proves, and the rules a promotion decision applies.
- [Governance and audit](../production/governance-and-audit.md): permissions, the audit ledger and signed skills.
- [Society](../orchestration/society.md): `harness.defineSociety`, a roster whose members are processes in this table.
- [Benchmarking](../production/benchmarking.md): the benchmark agent, a different program that is also called a harness.

## Terms

- [Governed runtime](../reference/glossary.md#governed-runtime)
- [Harness](../reference/glossary.md#harness)
- [Agent process](../reference/glossary.md#agent-process)
- [Receipt](../reference/glossary.md#receipt)
- [Promotion decision](../reference/glossary.md#promotion-decision)
- [Organ](../reference/glossary.md#organ)

## Next steps

<!-- cards -->
- [Governed processes](../orchestration/governed-processes.md): write an agent process and read its record.
- [Receipts and evidence](receipts-and-evidence.md): what the ledger holds and what it proves.
- [Tool calls and approvals](tool-calls-and-approvals.md): the checks a tool call passes in `runAgent`.
<!-- /cards -->
