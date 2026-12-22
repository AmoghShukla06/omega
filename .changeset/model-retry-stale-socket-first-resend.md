---
"@omega/core": patch
---

Fixed: with `connectionBackoff` on (as Omega's own clients set it), a model call whose socket was closed or reset before any response, which is nearly always a stale kept-alive socket the server dropped during an idle gap, is now sent again after a random 0-50 ms (never more than `floorMs`) instead of the 1-1.5 s floor. The resend opens a new connection, so the floor wait only added dead time to the turn. Only a call's first connection-class resend changes: a refused connect, a stream cut before output, and every later resend keep the `floorMs * 2 ** n` schedule, and a server that resets every request still gets the same number of sends.
