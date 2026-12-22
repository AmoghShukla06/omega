---
"@omega/cli": patch
---

Fixed: starting a chat no longer deletes background-task checkouts that belong to another repository, or to a chat in another folder of the same repository. The cleanup of checkouts older than `OMEGA_WORKTREE_SWEEP_MAX_AGE_H` (24 hours by default) read only this folder's saved sessions but looked at every repository's checkouts, so another project's running task could lose its files. It now looks only at this repository's checkouts from sessions saved in this folder's session store.
