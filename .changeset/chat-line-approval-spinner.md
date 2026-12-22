---
"@omega/cli": patch
---
Fixed: in line mode, the activity spinner no longer draws over an approval question. The spinner and the question wrote to the same terminal through two different outputs, so the pause that stops the spinner while a question waits never reached it: it repainted the row about ten times a second and what you typed could not be seen. It now stops until you answer, and your answer stays on screen.
