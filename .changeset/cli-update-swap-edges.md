---
"@omega/cli": patch
---

Fixed: `omega update rollback` no longer runs at the same time as an update. While an update of the same user runs, it changes nothing and says so; before, both could report success and one of the two versions was lost.

Fixed: a power cut soon after an update of an npm install no longer leaves an omega of empty files. The new copy is written through to the disk before it replaces the old one.

Fixed: an update of an npm install no longer loses an optional package without a word when npm leaves it out, such as the one behind the browser tools. `omega update` and `omega update rollback` go on, say what does not work without it and print the npm command that puts it back. The background update keeps the installed version; its log line and the launch notice name the package and `omega update`.

Fixed: the free space check looks at the disk npm really uses for its downloads when `cache` is set in an npmrc file.

Fixed: the background update of an npm install also runs when a proxy is set, for example with `HTTPS_PROXY`. It waited for its own launcher, so it never updated and stayed for up to 12 hours.
