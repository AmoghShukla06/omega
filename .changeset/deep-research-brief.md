---
"@omega/cli": patch
---

Added: `/deep-research <question>` starts a researcher in the background and saves its answer as a Markdown brief in `research/`, with a summary, findings, conflicts and open questions. The researcher is asked to give a source and an access date for each finding. Asking the same question again makes a new file, so a brief you edited is never overwritten. Before, the command only named other commands.
