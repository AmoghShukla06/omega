---
"@omega/cli": patch
---

Fixed: a Gemini request refused because its API key is invalid or expired is now counted as an authentication error in usage telemetry. Google answers a bad key with HTTP 400 `INVALID_ARGUMENT` ("API key not valid", reason `API_KEY_INVALID` or `API_KEY_EXPIRED`) rather than 401 or 403, so these were reported as an unclassified 400. Other 400 responses are classified as before.
