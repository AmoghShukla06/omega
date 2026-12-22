// lane cause (C3): the deploy client's RevisionControlError carries `refusal` only for the four fixed refusal texts,
// through both the HTTP and the docker-exec transports. Deterministic transport fixtures; real client validation.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { RevisionControlError, revisionControl, revisionControlExec } from "./revision-control-client.js";

const FIXED = ["Revision admission refused: stopped", "Revision admission refused: generation", "Revision admission refused: tickets", "Revision ownership lost"] as const;
const runtime = { deploymentId: "refusal-fixture", revision: 2, runtimeId: "runtime-two", incarnation: "boot-two" };
const request = { operationId: "replace-2", runtime, expectedAdmissionGeneration: 3 };
const endpoint = "http://127.0.0.1:8791", bearer = "refusal-client-fixture", id = "b".repeat(64);
const envelope = (status: number, body: unknown) => ({ code: 0, stdout: JSON.stringify({ status, body }), stderr: "" });
afterEach(() => { vi.unstubAllGlobals(); });

async function failures(body: unknown, status = 409): Promise<RevisionControlError[]> {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body, { status })));
  const docker = vi.fn<DockerRunner>(async () => envelope(status, body));
  const http = await revisionControl(endpoint, bearer, runtime, "activate", request).then(() => undefined, (error: unknown) => error);
  const exec = await revisionControlExec(docker, id, 8791, bearer, runtime, "activate", request).then(() => undefined, (error: unknown) => error);
  for (const error of [http, exec]) expect(error).toBeInstanceOf(RevisionControlError);
  return [http, exec] as RevisionControlError[];
}

describe("OME57-CLIENT: RevisionControlError refusal", () => {
  it.each(FIXED)("OME57-CLIENT-1: a 409 activation_conflict with cause %s carries it as refusal on both transports", async message => {
    for (const error of await failures({ error: "activation_conflict", cause: message })) {
      expect(error.refusal).toBe(message);
      expect(error.outcome).toBe("unknown");
    }
  });

  it("OME57-CLIENT-2 GUARD: no cause field leaves refusal undefined", async () => {
    for (const error of await failures({ error: "activation_conflict" })) expect(error.refusal).toBeUndefined();
  });

  it("OME57-CLIENT-3 GUARD: arbitrary cause text is never carried, in refusal or in the message", async () => {
    const texts = ["Revision admission refused: other", "Revision admission refused: stopped /home/x", "marker-arb /home/alice/.config", "", " Revision ownership lost"];
    for (const cause of [...texts, 7, null, { message: FIXED[0] }, [FIXED[0]]]) {
      for (const error of await failures({ error: "activation_conflict", cause })) {
        expect(error.refusal).toBeUndefined();
        expect(error.message).not.toContain("marker-arb");
        expect(error.message).not.toContain("/home/");
      }
    }
  });

  it("OME57-CLIENT-4 GUARD: a fixed cause on a non-409 reply is not carried", async () => {
    for (const status of [500, 401]) for (const error of await failures({ error: "activation_conflict", cause: FIXED[0] }, status)) expect(error.refusal).toBeUndefined();
  });

  it("OME57-CLIENT-5 GUARD: the class message does not embed the refusal text", async () => {
    for (const error of await failures({ error: "activation_conflict", cause: FIXED[1] })) expect(error.message).not.toContain("admission refused");
  });
});
