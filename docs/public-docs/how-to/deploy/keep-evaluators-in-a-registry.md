# Keep evaluators in a registry
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/evaluator-registry applies-to=sdk -->

Store a named evaluator, update its definition, and read or delete its versions from TypeScript.

## When to use

- Several callers need the same stored evaluator definition.
- You want to read an earlier definition without changing the latest one.

## When not to use

- You only need to start an agent run: [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md).
- You need Python connection setup: [Connect from Python](../../deploy/connect-from-python.md).

## Before you start

- A local support-bot server, its URL and its token. From a checkout, create the token file and serve the fixture; `omega serve token` prints only the token's digest, and the server accepts the file or that digest ([Token file and digest](../../reference/cli/serve.md#token-file-and-digest)). The steps below use no model, so no key is needed.
  <!-- verified-by: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.test.ts -->
  ```sh
  node packages/cli/dist/index.js serve token --file .omega/serve/token
  node packages/cli/dist/index.js serve --project examples/docs/deploy/omega-deploy/support-bot --token-file .omega/serve/token --port 8080
  ```
  Set `OMEGA_URL=http://127.0.0.1:8080` and `OMEGA_TOKEN` to the file's contents. A different deployment works the same way ([Call a deployed agent from code](../../deploy/connect-to-a-deployment.md)).
- The JavaScript SDK ([Installation](../../get-started/installation.md)).
- Unused evaluator names for the example. It creates definitions and deletes them at the end.

The [Python client](../../deploy/connect-from-python.md) has the same calls: `client.evaluators.create(...)`, `client.evaluators.get(...)`, `client.evaluators.get_version(...)`, `client.evaluators.list(...)` and `client.evaluators.delete(...)`. The tested Python version of this example is `examples/docs/how-to/deploy/evaluator-registry/evaluator_registry.py`.

Creating a registry entry stores a definition; it does not run a judge or call a model. These steps use the support-bot server without running its agent.

<details><summary>Source</summary>

Creation validates and stores the definition: `packages/studio/src/evaluators/routes.ts:27-33`, `packages/studio/src/evaluators/store.ts:22-37`. JavaScript methods and types: `packages/sdk/src/remote/client.ts:600-622`, `packages/sdk/src/remote/types.ts:266-308`. Python methods: `sdks/python/omega_client/src/omega_client/__init__.py:481-515`.

</details>

## Steps

<!-- steps -->
### Import the client

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L3-L6 -->
```ts
import {
  connect, RemoteAgentError, type RemoteAgentClient,
  type RemoteEvaluatorList, type RemoteEvaluatorVersion
} from "@omega/sdk";
```

### Create a definition

A name is 1–40 lowercase letters, digits or hyphens, starting with a letter. The first definition gets version 1. `judge` is an experiment evaluator specification, not executable code.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L8-L21 -->
```ts
// Step 1: create two definitions. Names identify evaluators; versions identify their payloads.
export async function createDefinitions(client: RemoteAgentClient) {
  // Create in reverse name order so the list's name ordering is visible later.
  const second = await client.evaluators.create({
    name: "docs-z-summary",
    judge: { kind: "output.contains", params: { text: "summary" } }
  });
  const first = await client.evaluators.create({
    name: "docs-answer-check",
    judge: { kind: "output.contains", params: { text: "order" } },
    description: "Checks the answer mentions the order."
  });
  return { first, second };
}
```

<details><summary>Source</summary>

Names and judge validation: `packages/studio-protocol/src/evaluator-registry.ts:56-59`, `packages/studio-protocol/src/evaluator-registry.ts:66-79`. Initial version: `packages/studio/src/evaluators/store.ts:29-29`.

</details>

### Create another version

Call `create` again with the same name. A changed judge or description creates the next version. Repeating the latest definition returns that same version and timestamp; object-key order in the judge does not matter. Comparison is against the latest version, not every past version.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L23-L38 -->
```ts
// Step 2: create under the SAME name with a changed judge, then repeat the new payload.
export async function reviseDefinition(client: RemoteAgentClient, first: RemoteEvaluatorVersion) {
  const body = {
    name: first.name,
    judge: { kind: "output.contains", params: { text: "shipping" } },
    ...(first.description === undefined ? {} : { description: first.description })
  };
  const changed = await client.evaluators.create(body);
  const unchanged = await client.evaluators.create(body); // Same version, not another increment.
  // Object key order is irrelevant; omitted defaults are not filled in by the registry.
  const reordered = await client.evaluators.create({
    ...body,
    judge: { params: { text: "shipping" }, kind: "output.contains" }
  });
  return { changed, unchanged, reordered };
}
```

<details><summary>Source</summary>

Version allocation and comparison: `packages/studio/src/evaluators/store.ts:19-37`. Canonical judge identity: `packages/studio-protocol/src/evaluator-registry.ts:106-113`. HTTP 201 for a new version, 200 for an unchanged definition: `packages/studio-protocol/src/conformance/openapi-evaluators.ts:20-26`.

</details>

### Read the latest and an earlier version

`get` reads the latest definition. `getVersion` reads a specific immutable version.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L40-L45 -->
```ts
// Step 3: read the latest version and the immutable version saved before the change.
export async function readVersions(client: RemoteAgentClient, first: RemoteEvaluatorVersion) {
  const latest = await client.evaluators.get(first.name);
  const older = await client.evaluators.getVersion(first.name, first.version);
  return { latest, older };
}
```

<details><summary>Source</summary>

Version reads: `packages/studio/src/evaluators/store.ts:38-44`, `packages/studio-protocol/src/conformance/openapi-evaluators.ts:33-43`.

</details>

### List a page at a time

A page contains the latest version of each name, ordered by name. `total` counts names, not versions. Use `limit` and `offset`; their defaults are 100 and 0. A zero limit returns an empty page. Do not edit the registry while walking these offset-based pages.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L47-L57 -->
```ts
// Step 4: page over names, not versions. Each item is that name's latest version.
export async function listPages(client: RemoteAgentClient) {
  const pages: RemoteEvaluatorList[] = [];
  for (let offset = 0; ; ) {
    const page = await client.evaluators.list({ limit: 1, offset });
    pages.push(page);
    offset += page.evaluators.length;
    if (page.evaluators.length === 0 || offset >= page.total) break;
  }
  return pages;
}
```

<details><summary>Source</summary>

Paging defaults and validation: `packages/studio/src/evaluators/routes.ts:34-40`, `packages/studio/src/evaluators/routes.ts:7-12`. Name ordering and count: `packages/studio/src/evaluators/store.ts:45-51`. Zero limit: `packages/studio-protocol/src/conformance/openapi-evaluators.ts:27-32`.

</details>

### Delete a definition

Deletion removes every version of a name, including older ones. The response names the evaluator and reports the number of versions removed.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L59-L86 -->
```ts
// Step 5: delete every version of both demo names, then verify latest AND pinned reads fail.
export async function deleteDefinitions(
  client: RemoteAgentClient, definitions: readonly RemoteEvaluatorVersion[]
) {
  const deleted = [];
  const missing = [];
  async function notFound(request: Promise<unknown>) {
    try { await request; } catch (error) {
      if (error instanceof RemoteAgentError && error.status === 404 &&
          error.code === "evaluator_not_found") {
        return { status: error.status, code: error.code };
      }
      throw error;
    }
    throw new Error("Deleted evaluator was still readable");
  }
  for (const definition of definitions) {
    const name = definition.name;
    deleted.push(await client.evaluators.delete(name));
    missing.push({
      name,
      latest: await notFound(client.evaluators.get(name)),
      older: await notFound(client.evaluators.getVersion(name, definition.version))
    });
  }
  const remaining = await client.evaluators.list();
  return { deleted, missing, remaining };
}
```

<details><summary>Source</summary>

Deletion and response: `packages/studio/src/evaluators/store.ts:52-56`, `packages/studio/src/evaluators/routes.ts:41-45`.

</details>

### Run the steps

Set `OMEGA_URL` and `OMEGA_TOKEN` to the local server's URL and token. `main` connects and runs the steps in order.

<!-- include: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.ts#L88-L101 -->
```ts
// Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const created = await createDefinitions(client);
  const revised = await reviseDefinition(client, created.first);
  const read = await readVersions(client, created.first);
  const pages = await listPages(client);
  const removed = await deleteDefinitions(client, [created.first, created.second]);
  const result = { created, revised, read, pages, removed };
  console.log(JSON.stringify(result));
  return result;
}
```
<!-- /steps -->

<details><summary>Source</summary>

Connection and bearer token: `packages/sdk/src/remote/client.ts:204-221`. Token validation rejects digests: `packages/sdk/src/remote/client.ts:2141-2145`.

</details>

## Check that it works

The test starts a real `omega serve` of support-bot on 127.0.0.1 with a temporary store and a token digest. It runs both examples against that server, without API keys or model calls.

<!-- verified-by: examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test \
  examples/docs/how-to/deploy/evaluator-registry/evaluator-registry.test.ts
```

It checks version changes, unchanged-definition reuse, historical reads, paging and deletion in both clients.

## If something goes wrong

- **400 `invalid_evaluator`.** Check the name, judge and description. A description allows at most 500 printable characters.
- **413 `payload_too_large`.** Keep the serialized judge JSON within 65,536 UTF-8 bytes.
- **413 `body_too_large`.** Keep the entire request body within the server's configured request-body limit.
- **404 `evaluator_not_found`.** The name does not exist, or all its versions were deleted.
- **404 `version_not_found`.** The name exists, but that version does not.
- **401.** Check that the token matches the local server's.

<details><summary>Source</summary>

Judge size limit: `packages/studio-protocol/src/evaluator-registry.ts:7`. Validation errors and HTTP statuses: `packages/studio-protocol/src/evaluator-registry.ts:10`, `packages/studio-protocol/src/evaluator-registry.ts:16-24`. Judge size and description validation: `packages/studio-protocol/src/evaluator-registry.ts:75-77`. Missing names and versions: `packages/studio/src/evaluators/store.ts:7-7`, `packages/studio/src/evaluators/store.ts:38-44`. Request-body limit: `packages/studio/src/evaluators/routes.ts:28-28`. Oversized declared and streamed bodies return `body_too_large`: `packages/studio/src/http/body.ts:43-48`, `packages/studio/src/http/body.ts:78-82`. Authentication responses: `packages/studio-protocol/src/conformance/openapi-evaluators.ts:4-7`.

</details>

## Related

<!-- cards -->
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md): connect and run an entry.
- [Connect from Python](../../deploy/connect-from-python.md): install and use the Python client.
- [SDK and core exports](../../reference/sdk-api.md): public JavaScript exports.
<!-- /cards -->
