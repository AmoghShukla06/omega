---
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Security: A public run share now masks every string under a sensitive field name, at any depth: an array under `apiKeys` or `password` and an object under `token` are masked item by item, with their shape kept, where before only a string directly under the name was. Under a name that is a secret itself (`password`, `privateKey`, `apiKeys`, not `passwordPolicy` or `tokens`) its numbers are masked too, so the bytes of a key serialized as a Buffer stay hidden. A secret named by a value is masked the same way: the `value` of a `{ name, value }` or `{ key, value }` pair, the second item of a `[name, value]` header tuple and the argument after a `--flag`. The share reads a field name through punctuation, compatibility forms, combining marks and zero-width characters (`private.key`), and a name that is sensitive as written stays masked when its folded form would read as a reference (`secret(ref)`, `api_key[ref]`). `isSensitiveSecretFieldName` also counts key-material names (`privateKey`, `signingKey`, `encryptionKey`, `accessKey`, `sessionKey`, `masterKey`, `hmacKey`, their encodings such as `privateKeyPem`, and `cookies`), while names that only point at a key (`publicKey`, `privateKeyId`, `accessKeyId`, `signingKeyPath`) stay readable. A share served after upgrading is masked again on read.
