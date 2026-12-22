---
"@omega/cli": patch
---

Fixed: the check `omega chat` runs after a turn that changed code no longer says PASS when no test ran. It reads the command that ran instead of its output, so printing a file that mentions `pytest`, or running `pytest --version` or `--collect-only`, is not a test run and cannot clear an earlier failure. Behind `|| true`, a pipe or `; echo done` it looks for the runner's own summary, and a run that reports no tests is a warning. A command line that exited with an error never counts as passed, whatever a check on it printed. `node --test`, scripts in a test folder such as `node test/run.js`, `tox`, and forms with options such as `npm --prefix web test`, `npm run -s test` and `make -C api test` now count.
