---
"@omega/cli": patch
---

Fixed: `omega models` and `omega providers` commands no longer delete the comments in a `models.yaml` someone wrote by hand. Every change (`models add`, `edit`, `remove`, `import`, `hide`, `unhide` and `compaction`, `providers add`, `discover` and `remove`, with or without `--project`) wrote the whole file again from its values, so comments, order, quoting and indentation were lost. A command now changes only the lines of the values it was asked to change. The result is read back before it is saved: when a file cannot be changed safely in place, or was edited while the command ran, the command changes nothing, names the field and the line, and exits 1. Removing a model or provider also removes the comments inside its entry. A provider id that starts with a digit is no longer written with quotes, which made the file unreadable.
