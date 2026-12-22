---
"@omega/cli": patch
---

Docs: [Run a messaging bot as a service](docs/public-docs/deploy/gateway-bot.md) now has a start script, a systemd user unit and a launchd agent that keep `omega gateway` running unattended. The installation page no longer says that `omega personal service install` writes a service definition: the public CLI refuses that command, and `omega personal recover --apply --install-service` is the one that writes it. The self-hosting page names all three refused `omega personal` commands.
