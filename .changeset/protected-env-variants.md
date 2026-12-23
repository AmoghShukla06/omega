---
"@omega/core": minor
"@omega/cli": minor
---

Changed: `omega chat` and `omega web` now also protect the variants of `.env`: `.env.local`, `.env.production`, `.env.development.local` and any other `.env.<name>`, in every folder of the workspace. File reads and writes, searches, instruction-file imports and the diffs chat puts in a model prompt all follow. A shell command that reads a usual variant, or copies from it, is refused; one that creates, changes or loads it asks first. The usual ones are `local`, `dev`, `development`, `test`, `staging`, `prod`, `production`, `preview` or `ci`, each also with `.local` after it. Templates stay readable and writable: a name whose last part is `example`, `sample`, `template` or `dist`, such as `.env.example` and `.env.local.example`. `.envrc` is not covered.

Added: an `antiLeak.forbiddenNames` entry may end in `.*`: `.env.*` covers those variants and not the templates. `createForbiddenNameTest` answers the same rule for one name.

Upgrade: nothing to change for `@omega/core` users. In chat and web, if your agent reads or edits a file such as `.env.local`, that call is now refused and the refusal names the file, as with `.env`. So is a command that reads it, such as `cat .env.local`. A command that creates or loads it, such as `cp .env.example .env.local` or `node --env-file=.env.local app.js`, asks first, and runs without a question under full access. Put the settings the agent needs in `.env.example`, or run the command in your own terminal.
