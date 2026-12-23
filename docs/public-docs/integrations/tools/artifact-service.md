# Artifact service
<!-- page: type=reference status=ready evidence=ci applies-to=sdk -->

An artifact store keeps contents by hash; `ArtifactService` from `@omega/core` adds filenames and versions on top of one. This page lists its options and the shape of what `load` returns. The store itself, `createArtifactFs` and `createS3ArtifactFs`, is on [The built-in toolkit](built-in-toolkit.md#the-artifact-store).

## ArtifactServiceOptions

`new ArtifactService(store, options)` takes a store such as `createArtifactFs(...)` and keeps a catalog that maps a filename in a scope to its saved versions. Each call takes a scope `{ appName, sessionId, userId?, orgId?, workspaceId? }`, and `service.bind(scope)` returns the same five operations with the scope fixed. The runtime gives tools these bound operations as `context.artifacts` when you pass `artifactService` to `new OmegaRuntime(...)`.

<!-- fields: ArtifactServiceOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `catalog` | `"auto"` \| `"memory"` | No | `"auto"` | Where the filename/version catalog lives. `"auto"` persists it as `.artifact-catalog.json` under the store's `root` when that is an absolute filesystem path, and otherwise keeps it in memory (for example over S3). `"memory"` always keeps a service-local, nonpersistent catalog. Any other value throws a TypeError from the constructor. |

<!-- /fields -->

<!-- include: examples/docs/integrations/tools/artifact-service/catalog.ts#L3-L26 -->
```ts
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const scope = { appName: "reports", userId: "ada", sessionId: "s-1" };

  const first = new ArtifactService(store); // catalog: "auto"
  await first.save(scope, "summary.md", { type: "text", text: "# Week 38" });
  const reopened = new ArtifactService(store);
  const scratch = new ArtifactService(store, { catalog: "memory" });

  const lines = [
    `auto, new instance: ${JSON.stringify(await reopened.listFilenames(scope))}`,
    `memory, new instance: ${JSON.stringify(await scratch.listFilenames(scope))}`
  ];
  try {
    new ArtifactService(store, { catalog: "disk" as "auto" });
  } catch (error) {
    lines.push(`catalog "disk": ${(error as Error).message}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

- **`catalog`** chooses where the filename and version catalog lives, `"auto"` when omitted. With `"auto"` and a store whose `root` is an absolute local path, as every `createArtifactFs` store's is, the catalog is the file `.artifact-catalog.json` in that root: a second service on the same store sees the first one's saves, and saves from several instances or processes on one machine take turns through a lock file beside it. A store without such a root, such as `createS3ArtifactFs`, gets a catalog in memory that ends with the service. `"memory"` keeps the catalog in memory in every case, even over a local store; use it for scratch artifacts or tests. Any other value throws a `TypeError` from the constructor.

Back up or move the catalog file together with the store's directory: blobs without the catalog have no names, and a catalog without its blobs makes `load` throw `not_found`. The catalog file is capped at 16 MiB; an oversized or unsafe catalog throws `ArtifactFsError` (`content_too_large` or `integrity_failed`). The lock is local, not distributed: do not share one catalog across machines.

## ArtifactSaveOptions

`save(scope, filename, content, options)` stores a `Uint8Array`, a text part (`{ type: "text", text }`) or a part with inline base64 `data`, and resolves to the new version, counting from 0 per filename. A part with only a URL is refused, not fetched.

<!-- fields: ArtifactSaveOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `mimeType` | `string` | No | — | Declared MIME type for this version. Overrides the part's `mimeType`; without either it is `text/plain` for a text part and `application/octet-stream` otherwise. The saved record also includes the byte-detected type, so callers can see when a declaration was corrected; a blank value or one containing NUL throws a TypeError before any blob is written. |

<!-- /fields -->

<!-- include: examples/docs/integrations/tools/artifact-service/save-options.ts#L3-L27 -->
```ts
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const artifacts = new ArtifactService(createArtifactFs({ root: join(base, "artifacts") }));
  const scope = { appName: "reports", sessionId: "s-1" };
  const csv = "region,total\nnorth,42\n";

  await artifacts.save(scope, "plain.txt", { type: "text", text: csv });
  await artifacts.save(scope, "totals.csv", { type: "text", text: csv }, { mimeType: "text/csv" });
  await artifacts.save(scope, "raw.bin", new TextEncoder().encode(csv));

  const lines: string[] = [];
  for (const name of await artifacts.listFilenames(scope)) {
    const loaded = await artifacts.load(scope, name);
    lines.push(`${name}: ${loaded?.mimeType}`);
  }
  await artifacts
    .save(scope, "blank.txt", { type: "text", text: csv }, { mimeType: " " })
    .catch((error: Error) => lines.push(`mimeType " ": ${error.message}`));
  const versions = await artifacts.listVersions(scope, "blank.txt");
  lines.push(`after the failed save: ${JSON.stringify(versions)}`);
  for (const line of lines) console.log(line);
  return lines;
}
```

- **`mimeType`** is the MIME type you declare for this version; `load` returns it as `declaredMimeType`. When omitted, the part's own `mimeType` applies, then `text/plain` for a text part and `application/octet-stream` for bytes or a binary part. Set it when the default is wrong, for example `text/csv` for a text part. The bytes are checked too: when they clearly hold another type, such as a PNG image, `load` returns that type as `mimeType`. A blank value or one containing NUL throws a `TypeError` before the blob is written, so the failed save takes no version.

Filenames are at most 255 UTF-8 bytes, without `/`, `\` or NUL. Ordinary names belong to the session; names starting with `user:` are shared by every session of the same `userId` in the same application, organization and workspace, and throw a `TypeError` without a `userId`.

## LoadedArtifact

`load(scope, filename, version?)` resolves to one saved version, or to `undefined` when the filename, or the exact version asked for, does not exist. A missing version does not fall back to the latest in any case.

`mimeType` is the type detected from the saved bytes, which the blob reference also carries. `detectedMimeType` repeats it and `declaredMimeType` keeps what the caller declared, so a version whose bytes did not match its declaration shows both.

<!-- fields: LoadedArtifact -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `version` | `number` | Yes | — | The version number that was read: the latest when none was requested. Versions start at 0. |
| `bytes` | `Uint8Array` | Yes | — | The content, read from the blob store and re-verified by it; a fresh copy on every load. |
| `mimeType` | `string` | Yes | — | The byte-detected MIME type used for the artifact and its blob reference. |
| `declaredMimeType` | `string` | No | — | The MIME type declared by the caller before byte detection. `ArtifactService.load` always sets it (a version saved before it was recorded reports `mimeType`); optional so other producers of this type still fit. |
| `detectedMimeType` | `string` | No | — | The MIME type detected from the saved bytes. Set like `LoadedArtifact.declaredMimeType`. |
| `ref` | `ArtifactRef` | Yes | — | The existing content-addressed blob, not a filename-based copy. |

<!-- /fields -->

<!-- include: examples/docs/integrations/tools/artifact-service/load.ts#L3-L29 -->
```ts
import { join } from "node:path";
import { ArtifactService, createArtifactFs } from "@omega/core";

export async function main(base: string) {
  const artifacts = new ArtifactService(createArtifactFs({ root: join(base, "artifacts") }));
  const scope = { appName: "reports", sessionId: "s-1" };

  await artifacts.save(scope, "plan.md", { type: "text", text: "Draft" });
  await artifacts.save(scope, "plan.md", { type: "text", text: "Final" }, {
    mimeType: "text/markdown"
  });

  const latest = await artifacts.load(scope, "plan.md");
  const first = await artifacts.load(scope, "plan.md", 0);
  const text = (bytes?: Uint8Array) => new TextDecoder().decode(bytes);
  const lines = [
    `latest: version ${latest?.version}, ${latest?.mimeType}, "${text(latest?.bytes)}"`,
    `version 0: ${first?.mimeType}, "${text(first?.bytes)}"`,
    `ref: ${latest?.ref.id.slice(0, 19)}…, ${latest?.ref.sizeBytes} bytes`,
    `version 7: ${await artifacts.load(scope, "plan.md", 7)}`,
    `missing.md: ${await artifacts.load(scope, "missing.md")}`
  ];
  await artifacts.delete(scope, "plan.md");
  lines.push(`after delete: ${await artifacts.load(scope, "plan.md")}`);
  for (const line of lines) console.log(line);
  return lines;
}
```

- **`version`** is the version read: the latest when none was asked for. A version that is not a non-negative integer throws a `RangeError`.
- **`bytes`** is the content, read from the store and hashed again, a new copy on each `load`. A blob removed from the store throws `ArtifactFsError` with `not_found`, and a changed one `integrity_failed`.
- **`mimeType`** is the type recorded by `save`, as described for `ArtifactSaveOptions` above.
- **`ref`** is the store's `ArtifactRef` for the blob, with `kind: "file"` and the `sha256`. Identical bytes share one stored blob (the same `id`, `sha256` and `sizeBytes`) under any filename or version, and the store keeps one copy; the ref's `contentType` follows each save's MIME type.

`delete(scope, filename)` removes every version of a filename from the catalog and leaves the blobs in the store. A later `save` continues the old numbering, so a version number does not name different content at any point. `listFilenames(scope)` and `listVersions(scope, filename)` return sorted names and ascending versions.

<details><summary>Source</summary>

The types are `packages/core/src/artifact-service.ts:14-88`. The constructor checks `catalog` and picks the catalog file (`packages/core/src/artifact-service.ts:126-132`). `save` resolves the MIME type before writing the blob, then allocates the version (`packages/core/src/artifact-service.ts:135-158`, `packages/core/src/artifact-service.ts:540-568`); `load` returns the recorded version, MIME type and ref and reads the bytes from the store (`packages/core/src/artifact-service.ts:161-177`); `delete` empties the catalog entry only (`packages/core/src/artifact-service.ts:197-204`). The tests also check that `"memory"` writes no catalog file, that a store with an `s3://` root keeps its catalog in memory, a part's own `mimeType`, and that two filenames with the same bytes share one stored blob.

</details>
