---
"@omega/cli": patch
---

Fixed: updating an npm install on a nearly full disk no longer breaks omega. `omega update`, the background update and `omega update rollback` first check the free space. With too little, they change nothing and say how much is needed; with none left at all, `omega update` also changes nothing, but reports a running update instead of the space. npm now fills a new copy beside the installed one. omega replaces the installed copy only when the new one is complete, starts and can open a chat; otherwise the installed one stays as it was. When a background update is refused or fails, `~/.omega/auto-update.log` says why. The next update removes the folder of an update that was stopped, unless it was stopped while it deleted the old copy at the very end.

Fixed: `omega update` on a Homebrew install checks the free space first, and no longer reports an update when the new version's chat does not start.

Fixed: the background update no longer replaces omega when a chat from the same npm install is already open. On Linux it did not see the open chat. It looks before npm starts, so it does not see a chat you open during the install.

Upgrade: the installed version runs its own update, so an update from 1.9.0 or older still works the old way once. Have about 170 MB free for it. If it has already left omega broken, free some space, run `rm -rf "$(npm root -g)"/@future-agi/.omega-*`, then `npm i -g @future-agi/omega`.
