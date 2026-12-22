---
"@omega/cli": patch
---

Fixed: a Gemini request refused for a bad or missing API key is now counted as an authentication error in usage telemetry on the route Omega uses. Google's OpenAI-compatible endpoint answers a bad key with HTTP 400 "Please pass a valid API key" and a missing key with HTTP 400 "Missing or invalid Authorization header.", both without the `API_KEY_INVALID` reason its native endpoint sends, so the earlier fix did not match it and these were still reported as an unclassified 400.
