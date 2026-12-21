// Pins the lines the "Screen tool output for secrets" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./screen-output-output.ts";

test("the model reads the redacted config; the run keeps the key", async () => {
  assert.deepEqual(await main(), [
    // brief: "the model-facing tool result carries one plain note the model reads ... placed with the masked
    // content." Paired RED: packages/core/src/runtime-tool-result-screen-model-note.test.ts.
    'model read: {"service":"billing","region":"eu-west-1","apiKey":"[Omega masked 1 secret-named field in this result before you saw it; its value was not available to you.]\\n[redacted]"}',
    "result.toolResults keeps the real key: true",
    "answer: Billing runs in eu-west-1."
  ]);
});
