# omega optimize
<!-- page: type=reference status=ready applies-to=cli -->

Synopsis, subcommands, flags, examples and exit codes of `omega optimize`.


## Synopsis

<!-- verified-by: packages/cli/src/optimize-generate.test.ts -->
```text
omega optimize
  omega optimize --plan omega.optimize.json [--json] [--selected-out selected.agent.json] [--repeats N]
  omega optimize --generate --plan omega.optimize.json [--selected-out selected.agent.json] [--repeats N] [--rounds N] [--candidates-per-round N]
      [--max-calls N] [--budget-usd N] [--seed N] [--json]
```

See [Full CLI help](../cli.md#omega-optimize) for the full help screen.
## Generate mode

`omega optimize --plan omega.optimize.json --generate [--rounds N] [--candidates-per-round K] [--max-calls M] [--budget-usd X] [--seed S] [--json]`

Without `--generate`, `omega optimize` scores the candidates the plan lists, as before. With `--generate`, it proposes new instructions itself (reflective mutation): each round it shows the `--provider` model the current best instructions, the fit-set cases they fail and the judges' feedback, and asks for an improved instruction set.

- The plan's first candidate is the current instructions. Its `evalSuites` are the fit set: every proposal is scored on them only, and the winner is selected on them only, under the plan's `constraints`.
- An optional `heldOutEvalSuites` list in the plan names held-out suites. They run once, after selection, for the current and the selected instructions, and are reported on their own (`Held-out (not used in selection)`). Without `--generate` the field is ignored.
- Each round prints the proposals and their fit scores, the best fit score so far, and a short diff of a kept proposal against the current instructions; `Score climb` lists the best fit score after each round.
- Bounds: `--rounds` (default 3), `--candidates-per-round` (default 2), `--max-calls` proposer calls (default rounds × candidates per round) and `--budget-usd` proposer dollars: a call is not started when the spend so far plus the dearest call so far would pass the budget, and a call whose cost cannot be told (no reported cost and no built-in price for the model) stops a budgeted run after it (`unpriced-call`) rather than counting as $0. The dollar bound counts proposer calls only, not the eval runs of the candidates. The run stops cleanly at the first bound it reaches and prints which one. A bound that is not a positive number exits 2 and runs nothing.
- For compatibility with older scripts, `--suite` is accepted but ignored in generate mode. Omega prints one warning line on stderr and uses the plan's `evalSuites`; pass the suites in the plan and select the plan with `--plan`. When no other plan path is given, the path after `--suite` is read as the plan, without a warning. The warning is not part of `--json` output.
- `--seed` (default 0) orders the failures shown to the proposer and sets each call's variation seed, so a deterministic model gives the same proposals, in the same order, and the same result.
- Promotion is unchanged: `Promotion gate` reports the existing held-out adaptation gate (no held-out case regresses, net improvement of at least one), the replay gate (no fit case the current instructions passed now fails) and the optimizer release gate. Without held-out suites a generated candidate is not promoted.

The same mode is the `generateOptimizationCandidates` API of `@omega/core`, with `promoteGeneratedOptimizationCandidate` for the gates.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded (`--help` always exits `0`). |
| `1` | Runtime, execution, or verification failure. |

See [Exit codes](../exit-codes.md) for command-specific exit codes.
