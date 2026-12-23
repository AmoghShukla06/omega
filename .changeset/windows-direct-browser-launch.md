---
"@omega/cli": patch
---

Fixed: opening a browser URL now passes the normalized URL directly to the platform opener, and on Windows invokes `rundll32.exe` by full path under `SystemRoot` (`System32\rundll32.exe`) with `url.dll,FileProtocolHandler` instead of `cmd /c start`, keeping query parameters containing `&`, `%`, `|`, `^`, spaces, and quotes intact.
