---
"@omega/cli": patch
---

Changed: a release now unpacks the packaged VS Code and Cursor extension, starts its bundled Agent Client Protocol server and finishes one prompt before the `.vsix` is attached or published, so a package whose server cannot start no longer ships. The publish workflow can also send the same `.vsix` to Open VSX; that stays off until a maintainer turns it on.
