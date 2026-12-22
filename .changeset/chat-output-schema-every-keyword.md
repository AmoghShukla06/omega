---
"@omega/cli": patch
---

Fixed: `omega chat --output-schema` now enforces the whole schema. `uniqueItems`, `contains`, `prefixItems`, `propertyNames`, `patternProperties`, `dependentRequired`, `dependentSchemas`, `if`/`then`/`else` and the common `format` values (`date-time`, `date`, `time`, `email`, `uri`, `uuid`, `ipv4`, `ipv6`, `hostname`) used to be skipped, so an answer that broke them still exited 0. Each entry of `schemaErrors` now names its place as a path such as `$/failing/0`, where it read `$.failing[0]`.

Changed: a schema with a constraint Omega cannot check, such as `unevaluatedProperties`, a remote `$ref`, a pattern that does not compile or a misspelled type, now stops the launch with exit code 2 before any model call. The message names the keyword, where it is, and for an unsupported keyword what to use instead. Unknown keywords and other `format` values stay notes, as JSON Schema says.
