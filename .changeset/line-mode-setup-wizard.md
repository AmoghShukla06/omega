---
"@omega/cli": patch
---

Fixed: `omega chat --no-tui --onboarding` (also `--getstarted`) opens the setup wizard; the flag did nothing in line mode. While a setup step is on screen, `next`, `back` and `skip` move through it instead of being sent to the model. Once you send a message, the words go to the model again, and `/getstarted` returns to the wizard.
