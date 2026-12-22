---
"@omega/core": patch
---

Fixed: the docs no longer say `LocalSandbox` confines shell writes on macOS only. The known issue is now "LocalSandbox confines shell writes on macOS and Linux, and secret reads only on macOS", the coding agent tutorial names Landlock next to Seatbelt, and the confinement module's own comment lists the `linux-landlock` mechanism. Secret reads are still denied by the kernel on macOS only.
