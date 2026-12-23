---
"@omega/core": minor
---

Added: `createRunShellJobs({ persistent: true })` makes a table of background shell jobs that a host can keep across runs. Pass it as the run option `shellJobs`, and a job that `shell` starts with `background: true` outlives its run: later runs given the same table can read and stop it. `view()` lists the jobs for a user interface, with secrets masked and the time each one ended, `poll(id)` reads one job's output, `stop(id)` stops one, `resetReads()` lets the next reads start over, and `reap()` stops them all. On macOS and Linux, jobs in a `LocalSandbox` also end when the host process is killed.

Upgrade: nothing to change. `shellJobs` is optional, and without it a background job still ends with its run.
