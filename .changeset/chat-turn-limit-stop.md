---
"@omega/cli": patch
---

Fixed: when a turn of a line-mode or one-shot `omega chat` uses every round `--max-turns` allows and the model still calls tools instead of answering, the failure now says so and names the flag, instead of "Turn failed. Details withheld." The status line and `/cost` count the tokens of a failed or interrupted turn, in the full-screen chat too, and piped input no longer gets a `/retry` hint that nobody can type.
