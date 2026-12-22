/**
 * The flag names `omega code-worker` declares: every `--name` it reads (a reader call in a module code-worker-command.ts
 * loads, as code-worker-equals-form.test.ts enumerates them) and every `--name` its own modules
 * (`packages/cli/src/code-worker-*.ts`) spell in quotes. A refusal uses it to tell a flag's name from a value glued to
 * it with no separator: `--api-key<value>` is named `--api-key with text glued to it (not shown)`,
 * since `--api-key` is declared; a name that is not declared is never shown, whatever ends it,
 * since a value may run into it (a passphrase of lowercase words is shaped like a name).
 *
 * code-worker-refusal-names.test.ts fails, naming the flag, when one of those is missing here. A name left here after
 * its flag is gone names a flag the CLI no longer reads; it is never part of a value.
 */
export const CODE_WORKER_DECLARED_FLAGS: ReadonlySet<string> = new Set(
  `
--ack-summary --adversarial-verify-retries --agent-id --agent-mailbox-store --agent-orchestration-receipt
--allow-accept-edits --allow-bypass-permissions --allow-missing-api-key --allowed-intent --alpha-parity --answer
--answer-delivery-id --answer-file --answer-json --answer-source --anthropic-beta --api-key --api-key-env
--apply-recovery --apply-recovery-before-run --artifact-plan-out --artifact-ref --as --at --auth-mode --available
--available-at --backend --base-ref --base-url --bench-dashboard --bench-env-file --bench-omega-cli
--benchmark-cycle-run-receipt --benchmark-dashboard --benchmark-env-file --benchmark-ladder-cycle-run-receipt
--benchmark-ladder-run-chain-receipt --benchmark-omega-cli --benchmark-repair-chain-receipt
--benchmark-repair-cycle-compare-receipt --benchmark-repair-cycle-run-receipt --benchmark-run-chain-receipt
--benchmark-run-next-receipt --benchmark-score-ladder-cycle-run-receipt --benchmark-score-ladder-run-chain-receipt
--benchmark-score-loop-cycle-run-receipt --benchmark-score-loop-repair-chain-receipt
--benchmark-score-loop-repair-cycle-compare-receipt --benchmark-score-loop-repair-cycle-run-receipt
--benchmark-score-loop-run-chain-receipt --benchmark-score-loop-run-next-receipt --benchmark-top-5-priority-plan
--benchmark-top-5-priority-run-next-receipt --benchmark-top5-priority-plan
--benchmark-top5-priority-run-next-receipt --brief-out --browser-approve --by --by-id --by-kind --caller --caller-kind --capture-learning --capture-patch
--capture-proof-learning --case-file-id --case-file-record-id --case-file-source --case-file-tag --case-record-id
--check --claim-lease-ms --claimed-by --claimer --claimer-id --claimer-kind --claude-bin --code-worker-learning-out
--confine-shell --flag --confidentiality --content --content-file --content-json --context-compact-fraction --context-compaction
--context-compaction-input-chars --context-compaction-keep-recent --context-deliveries --context-engage-min-tokens
--context-max-chars --context-max-fresh-starts --context-ref --context-stall-turns --context-stuck-repeats
--context-window-max --continue --continuity-mailbox-store --continuity-session-id --continuity-store
--conversation-id --cost-budget-usd --created-at --cwd --daemon --debug --deep-ports --delegated-record-id
--delegated-session-id --delegated-work-dispatch-run-eval --delegated-work-release-evidence-out
--delegated-work-store --delivery-id --dispatch-run-eval --dry-run --echo --embodiment --embodiment-store
--emit-only --env-file --eval-id --eval-record-id --evaluated-at --evaluation-record-id --evidence-ref
--executed-verify --executed-verify-retries --expected-response-by --expires-at --filter --fix --forever --forge-governed
--forged-tool-store --fresh --from --from-id --from-kind --full --get-regexp --grant-ttl --handoff-out --help
--hosted-worker-control --hosted-worker-control-stream --id --idle-timeout-ms --include-expired
--include-mailbox-context --include-optional-learning-artifacts --inherit-env --input --input-file --instructions
--integrator --integrator-kind --integrator-name --intent --interactive-context-max-chars
--interactive-context-turn-max-chars --interactive-context-turns --interactive-session-artifact-ref
--interactive-session-evidence-ref --interactive-session-receipt-id --interactive-session-record-id
--interactive-session-source --interactive-session-store --interactive-session-tag --interactive-supervisor
--interactive-supervisor-id --interactive-supervisor-kind --is-inside-work-tree --json --jsonl --key --learning
--learning-agent-id --learning-agent-model --learning-agent-name --learning-artifact-plan-out --learning-input
--learning-out --learning-store --learning-tag --lease-ms --limit --llm-call-timeout-ms --loop --mailbox-id
--mailbox-objective --mailbox-parent-delivery-id --mailbox-result-delivery-id --mailbox-session-id --mailbox-store
--mailbox-task-delivery-id --mailbox-thread-id --main --main-id --max-attempts --max-deliveries --max-diff-bytes
--max-files --max-idle-polls --max-pending --max-retries --max-stderr-chars --max-stdout-chars --max-tokens
--max-turns --max-untracked-files --mcp-max-timeout-ms --mcp-timeout-ms --memory-ref --message-file --message-id --message-metadata-json --metadata-json
--min-score --minimal --minimum-score --model --model-retries --name --name-only --native-dispatch-run-eval
--native-worker-pool-eval --no-ack --no-auto-compact --no-auto-resume --no-command-approval --no-diff --no-eval --no-ext-diff --no-forge-governed
--no-idle-limit --no-index --no-learning --no-memory --no-model-retry --no-patch-diff --no-redact-patch
--no-require-ack --no-resume --no-resume-interactive-session --no-resume-worker-session --no-save --no-save-eval
--no-save-interactive-session --no-save-worker-session --no-textconv --no-ui-prototype-readiness-out --now --null
--numstat --oauth --oauth-authorize --oauth-client-id --oauth-redirect --oauth-resource --oauth-scope --oauth-token --objective --once
--orchestration-receipt --orchestration-scripts --out --owner-id --pair --parent-delivery-id --participant --participant-id --paste
--patch-base --patch-capture-id --patch-capture-record-id --patch-out --patch-record-id --patch-source
--patch-summary --peer-edge --pending --permission-mode --plain --plan-id --policy-metadata-json --poll-ms --preaction-deny
--priority --profile --prompt --prompt-file --proof-learning-out --proof-out --proof-record-id
--proof-release-evidence-out --proof-source --proof-tag --prototype-readiness-id --prototype-readiness-out
--provider --provider-id --question-delivery-id --quiet --readiness-out --realtime-speech-conformance
--reasoning-effort --recent --recent-deliveries --recent-turns --record-id --recover-before-run
--recover-stale-workers --recovery-at --recovery-execution --recovery-now --recovery-plan-id --recovery-preflight
--recovery-record-id --recovery-record-source --recovery-record-tag --recovery-session-limit
--recovery-stale-after-ms --release --release-api-key-env --release-api-server --release-control-plane
--release-evidence-out --release-id --release-server --release-server-api-key-env --repair-chain-receipt
--repair-cycle-compare-receipt --repair-cycle-run-receipt --repl-out --repl-record-id --repl-record-source
--repl-record-tag --repl-session-record-id --require-ack --require-agent-orchestration-ready
--require-agent-orchestration-receipt --require-agent-orchestration-receipt-ready --require-bench-ready
--require-benchmark-dashboard --require-benchmark-leaderboard-ready --require-benchmark-ready
--require-code-worker-patch-release-gate --require-code-worker-repl-session --require-consolidated-patch
--require-delegated-work-dispatch-run-eval --require-dispatch-run-eval-ready --require-final-content
--require-full-no-ui-prototype-ready --require-merged-patch --require-native-dispatch-ready
--require-native-worker-pool-ready --require-no-ui-prototype-ready --require-orchestration-ready
--require-patch-integration --require-patch-lifecycle --require-patch-release-gate --require-patch-review
--require-realtime-speech --require-realtime-speech-conformance --require-recovery-execution-ready
--require-repl-session --require-reviewed-patch --require-speech-conformance-ready --require-speech-provider
--require-speech-provider-conformance-ready --require-speech-ready --require-terminal-bench-top5-ready
--require-terminal-cockpit --require-terminal-repl --require-top5-benchmark-ready --require-worker-pool-eval-ready
--require-worker-recovery-execution-ready --require-worker-recovery-ready --require-worker-supervisor-pool-eval
--require-working-prototype-ready --responses-api --resume-interactive-session --resume-session-record
--resume-worker-session --retry-window --reuse --reviewer --reviewer-id --role --runbook --runtime-session-orchestration-receipt
--sandbox-root --save-case-file --save-interactive-session --save-proof-record --save-recovery-record
--save-repl-record --save-session-record --save-worker-session --scope --score-ladder-cycle-run-receipt
--score-ladder-run-chain-receipt --score-loop-cycle-run-receipt --score-loop-repair-chain-receipt
--score-loop-repair-cycle-compare-receipt --score-loop-repair-cycle-run-receipt --score-loop-run-chain-receipt
--score-loop-run-next-receipt --server --server-api-key-env --server-url --session --session-id --session-out
--session-record-id --session-store --society-depth --source --speech-api-key-env --speech-base-url --speech-max-utterance-ms --speech-min-chunk-bytes
--speech-min-silence-ms --speech-model --speech-pcm-channels --speech-pcm-sample-rate --speech-provider --speech-provider-conformance --speech-provider-conformance-report
--speech-provider-id --speech-transcribe-model --speech-utterance --speech-voice --spend-default-ceiling --spend-input-per-million-usd
--spend-max-tokens --spend-max-usd --spend-output-per-million-usd --spend-warn --state --status --stdin --store
--strict-no-ui-prototype --subject --summary --tag --takeover --takeover-reason --task --task-file --task-id
--task-prefix --team-receipt --temperature --terminal-bench-env-file --terminal-bench-omega-cli
--terminal-bench-top5-priority-plan --terminal-bench-top5-priority-run-next-receipt --terminal-profile --thread-id
--timeout-ms --timestamp --to --to-id --to-kind --token-budget --token-file --tool-concurrency --tool-max-timeout-ms --tool-timeout-ms
--top5-priority-plan --top5-priority-run-next-receipt --trace-id --trace-out --trace-ref --ttl --updated-at
--verbose --watch --with-mailbox-context --work-item-id --worker --worker-capability --worker-control-answer
--worker-control-answer-arg --worker-control-answer-command --worker-control-answer-cwd --worker-control-answer-file
--worker-control-answer-json --worker-control-answer-timeout-ms --worker-control-file --worker-control-poll
--worker-control-poll-hosted --worker-control-poll-ms --worker-control-poll-server --worker-control-poll-timeout-ms
--worker-control-responder --worker-control-responder-file --worker-control-responder-json
--worker-control-stream-hosted --worker-control-stream-server --worker-event-max --worker-event-prefix --worker-id
--worker-kind --worker-name --worker-pool-eval --worker-question-answer --worker-question-answer-arg
--worker-question-answer-command --worker-question-answer-cwd --worker-question-answer-file
--worker-question-answer-json --worker-question-answer-timeout-ms --worker-question-delivery-id
--worker-question-responder --worker-question-responder-file --worker-question-responder-json
--worker-recovery-execution --worker-recovery-execution-record --worker-session-store --worker-supervisor-pool-eval
--workspace --workspace-id --workspace-ref --worktree-lease-id --write-memory --yes
`
    .trim()
    .split(/\s+/)
);
