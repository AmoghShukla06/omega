---
"@omega/cli": patch
---

Fixed: `omega society run` on the `fixed` and `tree` routes now lets members read and search the current directory with read-only file tools (`file_list`, `file_read`, `grep`, `find_files`), under the chat's path rules. Before, members without `--member-copies` had no file tools and guessed what the files named in the goal held, and the run could still report `verified: true` for code written against that guess. On every route, a model that takes no tools is now called again without them, so its members still answer; the report's new `note` says that they could not read the directory. Members still cannot change a file or run a command in the directory without `--member-copies`. A passed execution check now adds `verification.note`, and a `Note` line without `--json`: the check ran the answer's own code in an empty folder, not against the project's files.
