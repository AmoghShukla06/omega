---
"@omega/cli": patch
---

Fixed: on an approval card with lines you have not read yet, an arrow or Tab now says "review hidden lines first" instead of doing nothing, and the Enter right after it repeats that reason once instead of denying. The card's key line names the key that shows the hidden lines (`v` or Ctrl-O) and stops offering the arrows until every line was on screen. If the highlight goes back to deny because new hidden lines appeared, the card says why. Approving still needs every line to have been on screen.
