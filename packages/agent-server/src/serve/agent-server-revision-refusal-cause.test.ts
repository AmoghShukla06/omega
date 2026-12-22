// lane cause (C3): the activation error keeps four fixed admission refusals as a fresh cause, and the real control
// server forwards only that cause text over HTTP. Real HTTP transport with a deterministic controller double.
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { RevisionActivationError } from "./agent-server-revision.js";
import { startRevisionControlServer } from "./revision-control.js";

const FIXED = ["Revision admission refused: stopped", "Revision admission refused: generation", "Revision admission refused: tickets", "Revision ownership lost"] as const;
const causeOf = (error: Error) => Object.getOwnPropertyDescriptor(error, "cause")?.value as unknown;

describe("OME57-CAUSE: RevisionActivationError cause", () => {
  it.each(FIXED)("OME57-CAUSE-1: keeps %s as a fresh value-free Error", message => {
    const original = Object.assign(new Error(message), { extra: "marker-extra" });
    const error = new RevisionActivationError(undefined, original);
    const cause = causeOf(error);
    expect(cause).toBeInstanceOf(Error);
    expect(cause).not.toBe(original);
    expect((cause as Error).message).toBe(message);
    expect(Object.getOwnPropertyNames(cause)).not.toContain("extra");
    expect(Object.keys(cause as Error)).toEqual([]);
    expect(String((cause as Error).stack)).not.toContain("marker-extra");
    expect(JSON.stringify(Object.getOwnPropertyDescriptors(error))).not.toContain("marker-extra");
  });

  it("OME57-CAUSE-2: the committed generation is kept alongside the cause", () => {
    const error = new RevisionActivationError(5, new Error(FIXED[1]));
    expect(error.committedAdmissionGeneration).toBe(5);
    expect((causeOf(error) as Error).message).toBe(FIXED[1]);
  });

  it("OME57-CAUSE-3 GUARD: drops lookalikes and non-Error values", () => {
    const secret = "marker-q7z /home/alice/.config/omega";
    const lookalikes: unknown[] = [
      new Error("Revision admission refused: stopped /home/x"), new Error("Revision admission refused: other"),
      new Error("Revision admission refused: stopped\n" + secret), new Error(" Revision admission refused: tickets"),
      new Error("revision admission refused: generation"), new Error("Revision ownership lost: " + secret), new Error(secret),
      ...FIXED, { message: FIXED[0] }, null, undefined, 7
    ];
    for (const original of lookalikes) {
      const error = new RevisionActivationError(3, original);
      expect(Object.hasOwn(error, "cause")).toBe(false);
      expect(JSON.stringify(Object.getOwnPropertyDescriptors(error))).not.toContain("marker-q7z");
    }
  });
});

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
type Runtime = { deploymentId: string; revision: number; runtimeId: string; incarnation: string };
async function fixture(thrown: () => unknown) {
  const token = randomUUID();
  const digest = `sha256:${createHash("sha256").update(token).digest("hex")}`;
  const runtime: Runtime = { deploymentId: "fixture-deployment", revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
  const request = { operationId: "replace-2", runtime, expectedAdmissionGeneration: 3 };
  const prepared = { protocol: 1, phase: "prepared", runtime } as const;
  const server = await startRevisionControlServer({ host: "127.0.0.1", port: 0, tokenDigest: digest,
    ready: async () => prepared, state: async () => prepared, activate: async () => { throw thrown(); } } as unknown as Parameters<typeof startRevisionControlServer>[0]);
  cleanups.push(() => server.close(50));
  return fetch(`http://127.0.0.1:${server.port}/revision/activate`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(request) });
}

describe("OME57-CAUSE: revision control server activation_conflict body", () => {
  it.each(FIXED)("OME57-CAUSE-4: a RevisionActivationError caused by %s answers 409 with that cause", async message => {
    const response = await fixture(() => new RevisionActivationError(undefined, new Error(message)));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "activation_conflict", cause: message });
  });

  it("OME57-CAUSE-5 GUARD: a plain Error answers exactly {error:activation_conflict}", async () => {
    const response = await fixture(() => new Error(FIXED[1]));
    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ error: "activation_conflict" });
  });

  it("OME57-CAUSE-6 GUARD: a RevisionActivationError without a kept cause, or with a lookalike, answers no cause", async () => {
    for (const thrown of [() => new RevisionActivationError(undefined, new Error("boom /home/x")), () => new RevisionActivationError(4),
      () => new RevisionActivationError(4, new Error("Revision admission refused: other")), () => new RevisionActivationError(4, FIXED[0]),
      () => FIXED[0]]) {
      const response = await fixture(thrown);
      expect(response.status).toBe(409);
      expect(await response.json()).toStrictEqual({ error: "activation_conflict" });
    }
  });
});
