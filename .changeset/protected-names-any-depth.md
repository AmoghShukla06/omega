---
"@omega/core": minor
"@omega/cli": patch
---

Changed: `omega chat` and `omega web` now protect `.git`, `.env`, `.ssh` and `.omega` in every folder of the workspace. File tools refuse them, `grep` and `find_files` leave them out, and so do the diffs chat puts in a model prompt. `secrets` stays protected at the root only, and other names such as `.env.example` stay readable. A folder added with `/sandbox-add-read-dir` stays readable.

Added: `antiLeak.forbiddenNames`, file and folder names a `LocalSandbox` or `DockerSandbox` refuses at any depth. `forbiddenPaths` entries are paths from the root, as before.

Upgrade: nothing to change for `@omega/core` users. A remote sandbox refuses a policy that sets `forbiddenNames`. A custom sandbox with a `searchProtection` method can return the names in `excludedNames`. In chat and web, if your agent reads or edits a file with one of these names in a subfolder, such as `packages/api/.env`, that call is now refused and the refusal names the file. Put the settings the agent needs in `.env.example`, or run a command that needs the real file in your own terminal. To let chat read a folder that has one of these names, add that folder itself: `/sandbox-add-read-dir <folder>`.
