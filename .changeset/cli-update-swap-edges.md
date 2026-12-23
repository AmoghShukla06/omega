---
"@omega/cli": patch
---

Fixed: `omega update rollback` no longer runs at the same time as an update. While an update of the same user runs, it changes nothing and says so; before, both could report success and one of the two versions was lost.

Fixed: a power cut soon after an update of an npm install no longer leaves an omega of empty files. The new copy is written through to the disk before it replaces the old one.

Fixed: an update of an npm install no longer loses an optional package without a word when npm leaves it out, such as the one behind the browser tools. `omega update` and `omega update rollback` go on, say what does not work without it and print the npm command that puts it back. The background update keeps the installed version; its log line and the launch notice name the package and `omega update`.

Fixed: the background update of an npm install no longer replaces the files of an omega that another account of the same npm prefix has open. It keeps the installed version while one is open. An omega whose account may not write in the package, for example after `sudo npm i -g`, now shows the package folder in its process title, so an update finds it too; an omega of another install does not hold the update up. When omega cannot tell, for example because the system hides the processes of other accounts, it also keeps the installed version, and the next launch says so once. An `install.sh` copy with a release server does the same. It also looks for an open omega again after the download, and keeps the download for the next time when it finds one. `omega update` and `omega update rollback --yes` by hand go on, and say that an open omega needs a restart.

Fixed: an update of an npm install says so when it cannot delete the replaced copy, about 85 MB, because another account owns it, such as root after `sudo npm i -g`. It prints the command that deletes it; the background update writes that command to `~/.omega/auto-update.log`. Before, only a warning in npm's output hinted at it.

Fixed: a slow update of an npm install no longer replaces a version that was installed while it ran, for example with `npm i -g`. It keeps that version, says so and reports no success.

Fixed: `omega update --check --background` started outside omega, for example by a script, no longer waits for its own launcher when a proxy such as `HTTPS_PROXY` is set. It never updated then, and stayed for up to 12 hours. The background update that `omega chat` starts was not affected.
