# omega learn
<!-- page: type=reference status=ready applies-to=cli -->

The model-learning dataset pipeline: weak tasks, a curated cohort, then training data. See [Full CLI help](../cli.md#omega-learn) for every flag inline.

## Synopsis

<!-- verified-by: packages/cli/src/chat/learned-skills-load-error.test.ts -->
```text
omega learn — model-learning dataset pipeline (weak tasks → curated cohort → training data)
  omega learn cohort --dataset <store.json> [--min-rows-per-capability N] [--min-total-rows N] [--json]
  omega learn export --dataset <store.json> [--out train.jsonl] [--holdout-out holdout.jsonl]
                     [--holdout-ratio 0.2] [--format openai-chat|prompt-completion]
  omega learn gate --baseline <results.json> --candidate <results.json>
                   [--max-regressions 0] [--min-net-improvement 1] [--score-tolerance 0.05]
                   [--max-score-variance 0.05] [--allow-one-sided-scores] [--json]
  omega learn loop --dataset <store.json> --base-model <id> --candidate-model <id> --train-file <train.jsonl>
  omega learn loop retention --receipts <receipts.json> [--json]
  omega learn loop imitate --peer-trace <trace.json> --task <task.json> [--json]
```

## Options and usage

Subcommands documented in `omega learn --help`:

- `cohort`
- `export`
- `gate`
- `loop`

Accepted flags:

- `--dataset`, `--min-rows-per-capability`, `--min-total-rows`, `--json`, `--out`, `--holdout-out`, `--holdout-ratio`, `--format`
- `--baseline`, `--candidate`, `--max-regressions`, `--min-net-improvement`, `--score-tolerance`, `--max-score-variance`, `--allow-one-sided-scores`, `--base-model`
- `--candidate-model`, `--train-file`, `--outputs`, `--dry-run`, `--receipts`, `--peer-trace`, `--task`

Run `omega learn --help` for interactive option descriptions and defaults without performing writes or network calls.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Command or target check failed at runtime. |
| `2` | Usage error or unknown option before execution. |
