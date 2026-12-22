---
"@omega/cli": patch
---

Fixed: updating an npm install on a nearly full disk no longer breaks omega. `omega update`, the background update and `omega update rollback` first check the free space, and say how much is needed when there is too little. npm now fills a new copy beside the installed one. omega replaces the installed copy only when the new one is complete, starts and can open a chat; otherwise the installed one stays as it was. When a background update does not happen, `~/.omega/auto-update.log` says why. Folders that a stopped update left behind are removed.

Fixed: `omega update` on a Homebrew install checks the free space first, and no longer reports an update when the new version's chat does not start.

Fixed: the background update no longer replaces omega while a chat from the same npm install is open. On Linux it did not see the open chat.

Upgrade: the installed version runs its own update, so an update from 1.9.0 or older still works the old way once. Have about 170 MB free for it. If it has already left omega broken, free some space, run `rm -rf "$(npm root -g)"/@future-agi/.omega-*`, then `npm i -g @future-agi/omega`.
