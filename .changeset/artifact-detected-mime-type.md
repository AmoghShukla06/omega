---
"@omega/core": minor
---

Added: `ArtifactService.load` and `context.artifacts.load` return `detectedMimeType`, the MIME type found in the artifact's bytes, beside `mimeType`, which stays the type given to `save`. It names common images, audio, video, PDF, ZIP and plain text types, and is `application/octet-stream` for anything else, HTML and SVG included. Go by it before you show or serve content from someone you do not trust. `declaredMimeType` repeats `mimeType`.
