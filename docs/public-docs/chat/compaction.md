# Compact a long chat
<!-- page: type=how-to status=ready backed-by=examples/docs/chat/ch1/sessions.ts applies-to=cli,chat -->

Compaction replaces older turns in a chat transcript with one model-written summary and keeps the recent messages. The summary is framed as reference material; the latest user message takes priority. In the transcript the summarizer reads, each message starts with a `[role]` header. A line inside a message that starts with a role header such as `[user]` gets a backslash before it, so quoted or tool text cannot pass for another turn.

The model receives the summary as one JSON string labelled untrusted data, not instructions; a resumed session shows it as readable text labelled `summary of earlier turns`.

The Omega Agents fold returns its summary the same way, as a user message under the progress-summary header. In its summarizer request, a line inside a message or the goal that starts with a label such as `user:` or `GOAL:` also gets a backslash. A later fold reads the earlier summary as input and replaces it with the new one, so the earlier summary leaves the context.

## Before you start

Open a new or saved session in `omega chat`. See [Sessions and context](sessions-and-context.md) for how to resume by title or ID.

## Steps

### Preview or fold older turns

Run `/compact --dry-run` to see how many turns would be folded and kept, without making a model call. Run `/compact` to adopt a summary. Use `--keep-recent <n>` to keep the last n turns whole, tool results included.

Interactive chat checks pressure after a turn in both the full-screen interface and line mode. Crossing 70% of the context window shows a forecast without a model call. At 90%, chat tries a fold once older turns can be folded safely. When both thresholds are crossed in one turn, the fold takes precedence over the forecast. Falling below 90% re-arms the fold; below 70%, the forecast. See [what the percentage measures](sessions-and-context.md#read-the-pressure-percentage). Later overflow drops the oldest messages, an adopted summary included, behind an `[EARLIER IN THIS TASK]` note ([details](sessions-and-context.md#when-old-messages-drop)).


### Set the automatic fold preference

Automatic folds are on by default. Use `/compact --auto off` to save an opt-out, or launch `omega chat --no-auto-compact` to skip automatic folds for that invocation. Use `/compact --auto on` to save an opt-in. A preferences file that cannot be read or parsed keeps automatic folds off. Chat does not read `OMEGA_TUI_AUTO_COMPACT`.

When automatic folds are off, line mode prints no forecast, 90% prompt or `autoCompaction` JSON record. The full-screen prompt at 90% names `/compact` and `/compact --auto on`. With `--no-auto-compact`, it explains that the saved setting applies to launches without the flag. When a fold runs automatically, its notice says `your saved opt-in` only for an explicit opt-in.

Under `--no-auto-compact`, the `/compact --auto` text or JSON receipt reports the saved setting, not the launch override. With no preferences file or with an empty JSON object, that receipt reports off even though chat without the launch override defaults to automatic folds. If saving fails, the receipt reports failure. Manual `/compact` stays available.

### Set the thresholds

<!-- verified-by: packages/cli/src/models-registry-command.test.ts -->
```bash
# Overall: fold at 85%, forecast at 60%, keep the last 6 turns as written (/config shows what is in effect)
omega models compaction --auto-compact 85 --forecast 60 --strategy keep-recent --keep-recent 6
# One model: fold at 80%, and keep a one-line gist of each tool result in the summary
omega models edit claude-sonnet-4-6 --provider anthropic --compact-at 80 --compact-strategy tool-gist
```

### Give the summary a focus

Add a heading named `Compact instructions` to a project instruction file listed by `/instructions`. Under it, write what to keep, for example: “Keep the schema decision, its rationale, and the next migration step.” Chat uses that section for manual and automatic folds. An explicit focus such as `/compact keep the API design` takes priority for that fold.

## Check that it works

The [session walkthrough](sessions-and-context.md#smallest-working-example) shows a dry run on the echo backend. Its receipt reports `modelSummaryCall=false` and has no boundary or summary usage.

Text output names the turns folded and kept, the size before and after, and `/history`. With `--json`, a completed fold reports a `context.compacted` boundary with `estTokensBefore` and `estTokensAfter`, and `summaryUsage` counts the summary tokens. A fold's usage, automatic or manual, counts toward `/cost`, `/status`, `--token-budget`, `--cost-budget-usd` and `--max-budget-usd`.

## If something goes wrong

- Without a [cache fork](../reference/configuration.md), a summary helper gets older turns as one transcript, without tools or handoffs. Chat refuses without a model call if the selected turns contain image, audio or file parts, if the active provider changed, or if the prompt and reserved output do not fit. It asks for a summary half their size. Output is capped at the lowest of 4,096 tokens, a quarter of the context window and the provider’s output limit.
- Manual `/compact` runs the summary with the chat agent’s instructions. Automatic compaction uses built-in instructions and no memory recall. Before either request, chat masks the known credential values that provider dispatch masks in tool, system and developer text.- A cutoff, empty summary or conflicting history rewrite prevents adoption. A fold keeps the turns if the summary would not shrink the transcript (usage, no boundary), or under 197 tokens (no call).

<details><summary>Source</summary>

Pressure, framing and re-arming: `packages/cli/src/chat/auto-compaction.ts:8-16`, `packages/cli/src/chat/auto-compaction.ts:39-65`. Reading and saving the preference: `packages/cli/src/chat/auto-compaction.ts:104-156`; wording of the notices: `packages/cli/src/chat/auto-compaction.ts:167-199`. The receipt reads the saved preference under the launch override: `packages/cli/src/chat/slash-command-composition.ts:1837-1847`. Line-mode dispatch: `packages/cli/src/chat-command.ts:3115-3153`; full-screen policy and notices: `packages/cli/src/chat/tui/live-controller.ts:4137-4164`.

Summary requests, refusal paths, usage and adoption: `packages/cli/src/chat/slash-command-composition.ts:1866-2127`. On a route that reported prompt-cache use, an automatic fold first resends the session's last request with its reply and one summary request that carries any older turns that request left out; the fork, its checks and when it is skipped: `packages/cli/src/chat/compaction-fork.ts:344-414`; sending it and reading its reply, whose tool calls never run: `packages/cli/src/chat/compaction-fork.ts:432-465`. Summary focus and receipts: `packages/cli/src/chat/compact-surface.ts:721-808`. Credential masking: `packages/core/src/summarizer-transcript-mask.ts:21-49`.


</details>

## Related

- [Sessions and context](sessions-and-context.md): resume, rewind and inspect a chat transcript.
- [Context engineering](../components/context-engineering.md): manage context in SDK runs.
