---
"@omega/core": minor
"@omega/cli": minor
---

Changed: `omega chat` and `omega web` now protect the variants of `.env` as they protect `.env`: `.env.local`, `.env.production`, `.env.development.local` and any other `.env.<name>`, in every folder of the workspace. File reads and writes, searches, instruction-file imports and the diffs chat puts in a model prompt all follow. A shell command is refused when it names a usual variant: `local`, `dev`, `development`, `test`, `staging`, `prod`, `production`, `preview` or `ci`, each also with `.local` after it. Templates stay readable and writable: a name whose last part is `example`, `sample`, `template` or `dist`, such as `.env.example` and `.env.local.example`. `.envrc` is not covered.

Added: an `antiLeak.forbiddenNames` entry may end in `.*`: `.env.*` covers those variants and not the templates. `createForbiddenNameTest` answers the same rule for one name.

Upgrade: nothing to change for `@omega/core` users. In chat and web, if your agent reads or edits a file such as `.env.local`, that call is now refused and the refusal names the file, as with `.env`. So is a command that names it, such as `cat .env.local`; one that only has a program load it, such as `node --env-file=.env.local app.js`, asks first, and runs under full access. Put the settings the agent needs in `.env.example`, or run the command in your own terminal.
