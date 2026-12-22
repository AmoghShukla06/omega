---
"@omega/cli": patch
---

Fixed: `omega society run --member-copies` now shows its approval cards. Before, no card appeared, every write and command of the members was refused, the members reported that you had declined them, and the run exited 0. The cards now come one at a time on the terminal, each names the member that asks, and a member's card shows the change against that member's own copy. A write you refuse stays out of the directory, also when the member then tries it through its shell. The card at the end lists what the approved work changed, and approving it applies those files.

Without a terminal on standard input and standard error, `--member-copies` is refused with exit 2 before any model call. A run whose members proposed changes and applied none now exits 1 with `deliverable: false` and the reason in `terminatedBy`; a refused command counts as a proposed change. A run that had nothing to change still exits 0. The default time limit with `--member-copies` is 1800 seconds, since the time a card waits for you counts; `--max-seconds` still sets it.
