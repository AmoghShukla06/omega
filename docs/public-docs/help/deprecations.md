# Deprecations
<!-- page: type=reference status=ready -->

Every name in Omega's public API that is marked deprecated, with what to use instead. A deprecated name still works and still type-checks; your editor shows it struck through.

## How deprecation works

- A name is deprecated by a `@deprecated` tag in its TSDoc, which says what replaces it. The table on this page lists every such tag in the packages' public entry points.
- From the first public release, a deprecated stable name keeps working through at least one minor release and is removed only in a major release; evolving and experimental names can go in a minor release ([Versioning](versioning.md#deprecations-and-removals)). No removal of a name below is scheduled.
- The `deprecated-usage` docs gate keeps deprecated names out of the examples on every other page, so the examples show the replacement.
- A new deprecation is announced in the [changelog](../../../CHANGELOG.md) under **Deprecated**.

To find the deprecated names your own code uses, open it in an editor that runs the TypeScript language service, which strikes each use through. `tsc` on its own does not report them.

## Summary

| Deprecated | Package | Since | Use instead |
| --- | --- | --- | --- |
| [`DEFAULT_VERIFIED_QUORUM`](#default_verified_quorum) | `@omega/core` | 2026-07-17 | The quorum object itself |
| [`ComputedResultFidelityLedger.record`](#computedresultfidelityledgerrecord) | `@omega/core` | 2026-09-16 | `observe` |
| [`EvidenceLedger.noteArtifactBackedCompute`](#evidenceledgernoteartifactbackedcompute) | `@omega/core` | 2026-09-16 | `noteArtifactBackedComputeObserved` |
| [`recomputeEvidence`](#recomputeevidence) | `@omega/core` | 2026-09-16 | `certifiedRecomputeEvidence` |
| [`ToolRepetitionDecision.reason`](#toolrepetitiondecisionreason) | `@omega/core` | 2026-09-16 | `finalizationBasis` |
| [`ToolRepetitionSnapshot.evidenceReady`](#toolrepetitionsnapshotevidenceready) | `@omega/core` | 2026-09-16 | `computeObserved` |
| [`AnthropicMessagesOptions.clientVersion`](#anthropicmessagesoptionsclientversion) | `@omega/core` | 2026-10-23 | Nothing: remove it; no mode sends a client identity header |
| [`AnthropicMessagesProvider.usesImpersonationSystemBlock`](#anthropicmessagesproviderusesimpersonationsystemblock) | `@omega/core` | 2026-10-23 | Nothing: its only value is `false` |
| [`createTerminalBenchReleaseTaskBinding` and its three constants](#terminal-bench-release-task-binding) | `@omega/bench` | 2026-07-24 | `captureUnattestedTerminalBenchTaskSnapshot` |

"Since" is the date of the first commit in this repository that carries the tag. A tag that was already in the code when that code was consolidated into this repository shows the consolidation date, 2026-07-17 or 2026-09-16, so it may be older.

## @omega/core

### DEFAULT_VERIFIED_QUORUM

The single-oracle quorum, `{ minDecisiveOracles: 1, minIndependentOracles: 1 }`. Pass the quorum object you mean where a promotion takes a `quorum`. With no `quorum`, `createVerifiedMemoryPromotion` uses this value, and `createVerifiedReleasePromotion` demands two independent oracles when a refuter is registered and one otherwise.

Exported from `@omega/core` and `@omega/core/harness-os-runtime` (`packages/core/src/harness-os/runtime/index.ts:77-83`). Declared at `packages/core/src/harness-os/runtime/verified-promotion.ts:64-65`. The defaults: `packages/core/src/harness-os/runtime/verified-memory-promotion.ts:176` and `packages/core/src/harness-os/runtime/verified-promotion.ts:135`.

### ComputedResultFidelityLedger.record

An alias of `observe(content)` that does not arm the fidelity check. Call `observe` instead.

Declared at `packages/core/src/computed-result-fidelity.ts:19-22`.

### EvidenceLedger.noteArtifactBackedCompute

An alias of `noteArtifactBackedComputeObserved()`. Call that instead.

Declared at `packages/core/src/evidence-ledger.ts:177-180`.

### recomputeEvidence

`EvidenceLedgerSnapshot.recomputeEvidence` and `SourceDiversityGateResult.recomputeEvidence` are aliases of `certifiedRecomputeEvidence`, and stay `false` while no certification is available. Read `certifiedRecomputeEvidence`.

Declared at `packages/core/src/evidence-ledger.ts:143-147` and `packages/core/src/evidence-ledger.ts:1152-1153`.

### ToolRepetitionDecision.reason

A fixed compatibility value. Read `finalizationBasis` for why a decision finalized the turn.

Declared at `packages/core/src/tool-repetition.ts:55-57`.

### ToolRepetitionSnapshot.evidenceReady

An alias of `computeObserved`. Read `computeObserved`.

Declared at `packages/core/src/tool-repetition.ts:84-85`.

### AnthropicMessagesOptions.clientVersion

Ignored. It set the version in the `user-agent: claude-code/<version>` header that `oauth` mode used to send. `AnthropicMessagesProvider` has stopped presenting itself as Claude Code, so no mode sends that header; remove the option. A Claude subscription works through Claude Code itself, as [Your Claude subscription through Claude Code](../chat/setup-and-login.md#your-claude-subscription-through-claude-code) shows.

Declared at `packages/core/src/models.ts:3351-3356`.

### AnthropicMessagesProvider.usesImpersonationSystemBlock

Its only value is `false`. It reported whether `oauth` mode put a Claude Code system block first in the system prompt; no mode adds one. Remove the check.

Declared at `packages/core/src/models.ts:4711-4714`.

## @omega/bench

### Terminal-Bench release task binding

`createTerminalBenchReleaseTaskBinding` derives a compatibility hash from caller-supplied task material, and the hash authorizes nothing. For a local diagnostic record of a task, call `captureUnattestedTerminalBenchTaskSnapshot`. The type `TerminalBenchReleaseTaskBinding` and the constants `OMEGA_TERMINAL_BENCH_RELEASE_TASK_ID_ENV`, `OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_ENV` and `OMEGA_TERMINAL_BENCH_RELEASE_TASK_BINDING_PROTOCOL` are kept so older code compiles, and have no replacement.

Declared at `packages/bench/src/terminal-bench-release-task-binding.ts:14-25`, `packages/bench/src/terminal-bench-release-task-binding.ts:95-100` and `packages/bench/src/terminal-bench-release-task-binding.ts:129-137`.

## Related

- [Upgrading](upgrading.md): moving to a newer commit, with a tested before and after for each breaking change in library code.
- [Changelog](../../../CHANGELOG.md): new deprecations, by date.
- [Versioning](versioning.md): what is stable today, and how changes are announced.
