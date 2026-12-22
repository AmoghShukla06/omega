---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: a one-shot `omega chat --verify-tree deep "<task>"` (or `--contract-verifier on`) whose work still fails its check after the repair rounds now prints what failed and exits 1. It used to print only the model's claim of success and exit 0. The last repair is checked too. `--json` records and the event stream carry the failure.

Upgrade: with the `contractVerifier` run option of `@omega/core`, a run whose last repair called tools gets one more check, which can add verifier model calls but never another repair round. `RunOutput.metadata.contractVerification` reports the last verdict and, for a failure, the counterexamples.
