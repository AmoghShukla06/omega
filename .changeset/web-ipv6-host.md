---
"@omega/cli": patch
---

Fixed: `omega web --host ::1` works. It used to print an address no browser could open and then crash at the first request, and `--host [::1]`, or an address with a space after it, did not start. The printed address now has brackets around an IPv6 address, `--host` takes it with or without them, and a request the server cannot parse gets a 400 or 404 instead of ending the process.
