---
"@omega/core": minor
"@omega/agent-harness": minor
"@omega/cli": patch
---

Fixed: a headless `omega chat "<prompt>"` coding run no longer reruns its whole test suite after it has already reported. The verify gate now counts direct `vitest`, `jest` and `tsc` runs (also through `npx`, `pnpm exec` or `cd <package> &&`) and a package's `typecheck` script as checks when they pass, and a line that only reads, such as `git status` or `git diff --check` after the tests, no longer asks for the checks again. A real change after the checks still gets the reminder, and so does a JavaScript test run behind a pipe, `;` or `||` whose output shows a failed file, a failed test or an unhandled error, or no longer shows the file count.

Added: `VerifyGatePolicy.readOnlyCall`, an optional hook that marks a call as read-only so it neither arms the gate nor interrupts a check, and the harness gate's `ignoreReadOnlyCommands` and JS-runner matching behind `extendedTestRunners`. The default strict gate is unchanged.
