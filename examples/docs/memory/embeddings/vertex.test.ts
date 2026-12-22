// The Vertex AI example against a stubbed endpoint: one token exchange, one predict call per side of
// the retrieval (records as RETRIEVAL_DOCUMENT, the query as RETRIEVAL_QUERY), the bearer token from
// the service account, and a ranking computed from the returned vectors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./vertex.ts";
import { installVertexStub, writeTestServiceAccount } from "./vertex-stub.ts";

test("createVertexEmbedder sends one batch per retrieval side with the minted token", async (t) => {
  t.mock.method(console, "log", () => {});
  const stub = installVertexStub();
  try {
    const { embedderId, results } = await main(writeTestServiceAccount(), "docs-project");
    assert.equal(embedderId, "vertex-embedder:text-embedding-004+task_type");
    assert.deepEqual(results.map((result) => result.record.content), [
      "Quarterly revenue was 2.3M USD, up 15%.",
      "Customer churn dropped to 4.2% in Q3."
    ]);

    const tokenCalls = stub.requests.filter((r) => r.url === "https://oauth2.googleapis.com/token");
    const predicts = stub.requests.filter((r) => r.url.endsWith(":predict"));
    // Concurrent cold calls share a single-flight token exchange.
    assert.equal(tokenCalls.length, 1);
    assert.equal(predicts.length, 2);
    assert.ok(predicts.every((r) => r.url ===
      "https://us-central1-aiplatform.googleapis.com/v1/projects/docs-project/locations/us-central1" +
      "/publishers/google/models/text-embedding-004:predict"));
    assert.ok(predicts.every((r) => r.authorization === "Bearer stub-access-token"));
    const sides = predicts.map((r) => (r.body as { instances: { task_type: string }[] }).instances);
    const bySide = Object.fromEntries(sides.map((instances) => [instances[0]!.task_type, instances.length]));
    assert.deepEqual(bySide, { RETRIEVAL_DOCUMENT: 3, RETRIEVAL_QUERY: 1 });
  } finally {
    stub.restore();
  }
});
