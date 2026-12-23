---
"@omega/cli": patch
---

Fixed: opening a browser URL on Windows now launches `rundll32.exe` directly with `url.dll,FileProtocolHandler` instead of invoking `cmd /c start`, keeping query parameters containing `&`, `%`, `|`, and `^` intact.
