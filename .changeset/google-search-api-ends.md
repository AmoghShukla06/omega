---
"@omega/core": patch
"@omega/cli": patch
---

Changed: the `google` web search provider now says that Google is ending the API it uses. Google has closed the Custom Search JSON API to new customers and ends it for everyone on 1 January 2027. When Google answers that the project has no access, or refuses the key or its project, the error says so and how to choose another provider, for example `TAVILY_API_KEY` with `OMEGA_SEARCH_PROVIDER=tavily`. In `omega chat`, the note about the search provider in use gives the date too. The provider still works for projects that have access, and no other provider changes.
