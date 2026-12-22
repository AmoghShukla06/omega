---
"@omega/cli": patch
---

Fixed: in the full-screen chat, `/model <name>` no longer opens another company's API-key field when the provider you use does not list that name. It opens the picker and says how to use the name with the connected provider (`/model <provider> <name>`) or with the provider that lists it. With no provider connected, the name still leads to the key field of the provider that lists it.
