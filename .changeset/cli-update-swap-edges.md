---
"@omega/cli": patch
---

Fixed: `omega update rollback` no longer runs at the same time as an update. While an update of the same user runs, it changes nothing and says so; before, both could report success and one of the two versions was lost.

Fixed: a power cut soon after an update of an npm install no longer leaves an omega of empty files. The new copy is written through to the disk before it replaces the old one.

Fixed: an update of an npm install no longer loses an optional package without a word when npm leaves it out, such as the one behind the browser tools. `omega update` and `omega update rollback` go on, say what does not work without it and print the npm command that puts it back. The background update keeps the installed version; its log line and the launch notice name the package and `omega update`.

Fixed: the free space check looks at the disk npm really uses for its downloads when `cache` is set in an npmrc file.

Fixed: when two accounts share one npm prefix, the background update of one no longer refuses every time because the other account has opened omega. It said that another omega process was running when none was.

Fixed: `omega update`, its rollback and the background update of an npm install work again when the package folder belongs to another account, such as root after `sudo npm i -g`, and the folder above it is yours. The replaced copy stays then, and omega prints the command that deletes it.

Fixed: a slow update of an npm install no longer replaces a version that was installed while it ran, for example with `npm i -g`. It keeps that version, says so and reports no success.

Fixed: `omega update --check --background` started outside omega, for example by a script, no longer waits for its own launcher when a proxy such as `HTTPS_PROXY` is set. It never updated then, and stayed for up to 12 hours. The background update that `omega chat` starts was not affected.
