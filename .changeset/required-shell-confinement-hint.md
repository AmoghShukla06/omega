---
"@omega/core": patch
---

Changed: when `confineShell: "required"` refuses a command because the Linux host cannot make the mount namespace, the message also says that a program that set the option itself can set `confineShell: "auto"` instead, since `OMEGA_SHELL_CONFINEMENT` does not change that option.
