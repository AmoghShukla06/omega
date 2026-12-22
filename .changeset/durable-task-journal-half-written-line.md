---
"@omega/core": patch
---

Fixed: `FileOmegaDurableTaskJournalStore` could delete a finished step that another process had saved. A store that read the journal while another process was in the middle of writing a line treated the whole line as read, and its next save rewrote the file without that step, so a resumed run could repeat the work. A line that is not finished yet is now read again, and a save that rewrites the file always starts from the file as it is on disk.

Upgrade: nothing to change. A step that was already lost cannot be brought back; a run that resumes without it runs that step again.
