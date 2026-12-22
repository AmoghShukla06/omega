// Media generation, keyless. The image engine, the store and the export are real; a recorded reply
// plays the art-directing text model and a stub plays the image service. The Vertex providers run
// their real request code against a stand-in for Google's endpoints and a throwaway key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, PLAN, responder } from "./replies.ts";
import { main as stubOutput } from "./stub-output.ts";
import { main as stub } from "./stub.ts";
import { throwawayKeyFile, withFakeGoogle } from "./vertex-fake.ts";
import { main as vertex } from "./vertex.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

export const STUB_EXPECTED = [
  'with a port:    "Autumn menu hero", autumn-menu-hero.png (70 bytes)',
  'without a port: "Autumn menu hero", mediaUnavailable=true',
  `prompt kept: ${PLAN.prompt}`
];

test("image engine: a text model plans, the port draws; with no port the plan is kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => stub(MODEL));
  assert.deepEqual(printed(log), STUB_EXPECTED);
  assert.equal(requests.length, 2, "one planning call per deliverable");
  assert.match(requests[0]!.view.messages.at(-1)!.text, /Requested aspect ratio: 16:9/);
  assert.match(result.drawn.html ?? "", /data:image\/png;base64,/, "the image is embedded in the HTML");
  assert.equal((result.planned.spec as { image?: unknown }).image, undefined);
});

test("the stub output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await stubOutput();
  assert.deepEqual(printed(log), STUB_EXPECTED);
});

test("Vertex providers: shared cached token, the regional endpoints, Veo polls, TTS voice", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.OMEGA_VERTEX_CREDS = throwawayKeyFile();
  delete process.env.GOOGLE_CLOUD_PROJECT;
  try {
    const { calls } = await withFakeGoogle(() => vertex());
    assert.deepEqual(printed(log), [
      "providers: vertex-imagen:imagen-4.0-fast-generate-001, vertex-veo:veo-3.0-fast-generate-001, " +
        "vertex-tts:en-US-Chirp3-HD-Charon, vertex:gemini-3.5-flash",
      "image: image/png, 9 bytes",
      "video: video/mp4, 9 bytes",
      "speech: audio/mpeg, 9 bytes"
    ]);
    const host = "https://us-central1-aiplatform.googleapis.com/v1/projects/docs-project/locations/us-central1";
    assert.deepEqual(calls.map((call) => call.url), [
      "https://oauth2.googleapis.com/token",
      `${host}/publishers/google/models/imagen-4.0-fast-generate-001:predict`,
      `${host}/publishers/google/models/veo-3.0-fast-generate-001:predictLongRunning`,
      `${host}/publishers/google/models/veo-3.0-fast-generate-001:fetchPredictOperation`,
      `${host}/publishers/google/models/veo-3.0-fast-generate-001:fetchPredictOperation`,
      "https://texttospeech.googleapis.com/v1/text:synthesize"
    ]);
    assert.deepEqual((calls[2]!.body as { parameters: unknown }).parameters, { sampleCount: 1, durationSeconds: 4 });
    assert.deepEqual((calls[5]!.body as { voice: unknown }).voice, { languageCode: "en-US", name: "en-US-Chirp3-HD-Charon" });
  } finally {
    delete process.env.OMEGA_VERTEX_CREDS;
  }
});
