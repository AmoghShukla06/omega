import { afterEach, describe, expect, it } from "vitest";
import { createVertexImagenProvider } from "./vertex-imagen.js";
import { createVertexTtsProvider } from "./vertex-tts.js";
import { createVertexVeoProvider } from "./vertex-veo.js";
import { resetSentBearerTokensForTests } from "./vertex-token-guard.js";
import type { ServiceAccount } from "./vertex-auth.js";

const UNUSED_ACCOUNT: ServiceAccount = {
  client_email: "sa@test.iam.gserviceaccount.com",
  private_key: "unused"
};

const SENT_TOKEN = "ya29.ref1371-secret-bearer-token-value-1234567890";

afterEach(() => {
  resetSentBearerTokensForTests();
});

describe("vertex bearer token masking & veo tokenSource guard", () => {
  it("masks echoed sent bearer token in vertex-imagen error bodies", async () => {
    const provider = createVertexImagenProvider({
      serviceAccount: UNUSED_ACCOUNT,
      project: "p",
      location: "us-central1",
      model: "imagen-4.0-generate-001",
      tokenSource: async () => SENT_TOKEN,
      fetch: (async () => new Response(`bad auth: Bearer ${SENT_TOKEN}`, { status: 403 })) as typeof fetch
    });
    const err = await provider.generateImages("a cat").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(SENT_TOKEN);
    expect((err as Error).message).toContain("[redacted]");
  });

  it("masks echoed sent bearer token in vertex-tts speech and music error bodies", async () => {
    const provider = createVertexTtsProvider({
      serviceAccount: UNUSED_ACCOUNT,
      project: "p",
      location: "us-central1",
      tokenSource: async () => SENT_TOKEN,
      fetch: (async () => new Response(`echoed token ${SENT_TOKEN}`, { status: 500 })) as typeof fetch
    });
    const speechErr = await provider.generateAudio("hello", { kind: "speech" }).catch((e: unknown) => e);
    expect(speechErr).toBeInstanceOf(Error);
    expect((speechErr as Error).message).not.toContain(SENT_TOKEN);
    expect((speechErr as Error).message).toContain("[redacted]");

    const musicErr = await provider.generateAudio("jazz", { kind: "music" }).catch((e: unknown) => e);
    expect(musicErr).toBeInstanceOf(Error);
    expect((musicErr as Error).message).not.toContain(SENT_TOKEN);
    expect((musicErr as Error).message).toContain("[redacted]");
  });

  it("guards vertex-veo tokenSource and masks echoed bearer token in start and poll error bodies", async () => {
    const badProvider = createVertexVeoProvider({
      serviceAccount: UNUSED_ACCOUNT,
      project: "p",
      location: "us-central1",
      model: "veo-3.0-fast-generate-001",
      tokenSource: async () => `${SENT_TOKEN}\ninjected`,
      fetch: (async () => { throw new Error("should not fetch"); }) as typeof fetch,
      sleep: async () => {}
    });
    const guardErr = await badProvider.generateVideo("a bird").catch((e: unknown) => e);
    expect(guardErr).toBeInstanceOf(Error);
    expect((guardErr as Error).message).toContain("line break");
    expect((guardErr as Error).message).not.toContain(SENT_TOKEN);

    const startFailProvider = createVertexVeoProvider({
      serviceAccount: UNUSED_ACCOUNT,
      project: "p",
      location: "us-central1",
      model: "veo-3.0-fast-generate-001",
      tokenSource: async () => SENT_TOKEN,
      fetch: (async () => new Response(`rejected ${SENT_TOKEN}`, { status: 403 })) as typeof fetch,
      sleep: async () => {}
    });
    const startErr = await startFailProvider.generateVideo("a bird").catch((e: unknown) => e);
    expect(startErr).toBeInstanceOf(Error);
    expect((startErr as Error).message).not.toContain(SENT_TOKEN);
    expect((startErr as Error).message).toContain("[redacted]");

    let calls = 0;
    const pollFailProvider = createVertexVeoProvider({
      serviceAccount: UNUSED_ACCOUNT,
      project: "p",
      location: "us-central1",
      model: "veo-3.0-fast-generate-001",
      tokenSource: async () => SENT_TOKEN,
      fetch: (async () => {
        calls += 1;
        if (calls === 1) return Response.json({ name: "projects/p/operations/1" });
        return new Response(`poll rejected ${SENT_TOKEN}`, { status: 500 });
      }) as typeof fetch,
      sleep: async () => {}
    });
    const pollErr = await pollFailProvider.generateVideo("a bird").catch((e: unknown) => e);
    expect(pollErr).toBeInstanceOf(Error);
    expect((pollErr as Error).message).not.toContain(SENT_TOKEN);
    expect((pollErr as Error).message).toContain("[redacted]");
  });
});
