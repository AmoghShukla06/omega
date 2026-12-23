---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Linux, shell commands in `omega chat` run again for root while another user is logged in. When that user had a private folder with GnuPG agent sockets, every command failed with exit code 125 and "socket directory is gone: /run/user/<uid>/gnupg".
