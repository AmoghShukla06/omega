import { describe, expect, it } from "vitest";
import {
  createOmegaHostedBackend,
  omegaOptionsFromPolicy,
  type OmegaHostedOptions,
} from "./omega.js";

/** A fetch stub that records each create body and answers with one sandbox; nothing leaves the process. */
function recordingFetch(): {
  readonly fetch: NonNullable<OmegaHostedOptions["fetch"]>;
  readonly bodies: unknown[];
} {
  const bodies: unknown[] = [];
  const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    return new Response(JSON.stringify({ sandbox: { id: "sbx_net", state: "running" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, bodies };
}

const base = { apiKey: "test-key", apiUrl: "https://omega.example" } as const;

describe("omega hosted backend network modes", () => {
  it("refuses egress, which the create request cannot carry, instead of creating an open sandbox", () => {
    const stub = recordingFetch();
    expect(() =>
      createOmegaHostedBackend({
        ...base,
        fetch: stub.fetch,
        network: "egress",
        allowHosts: ["api.example.com"],
      }),
    ).toThrow(/cannot enforce an egress allow-list/);
    expect(stub.bodies).toEqual([]);
  });

  it("refuses an egress policy on the way from the sandbox policy to the backend", () => {
    const stub = recordingFetch();
    const options = omegaOptionsFromPolicy({
      mode: "remote",
      provider: "omega",
      network: "egress",
      egressAllowlist: ["api.example.com"],
    });
    expect(() => createOmegaHostedBackend({ ...base, ...options, fetch: stub.fetch })).toThrow(
      /egress/,
    );
    expect(stub.bodies).toEqual([]);
  });

  it("refuses a mode it does not know rather than opening the network", () => {
    const stub = recordingFetch();
    expect(() =>
      createOmegaHostedBackend({
        ...base,
        fetch: stub.fetch,
        network: "full" as unknown as "open",
      }),
    ).toThrow(/not supported/);
  });

  it.each([
    [undefined, "none", true],
    ["none", "none", true],
    ["open", "full", false],
  ] as const)("sends network %s as %s", async (network, wire, blocked) => {
    const stub = recordingFetch();
    const backend = createOmegaHostedBackend({
      ...base,
      fetch: stub.fetch,
      ...(network === undefined ? {} : { network }),
    });
    expect(backend.networkBlocked).toBe(blocked);
    await expect(backend.create()).resolves.toBe("sbx_net");
    expect(stub.bodies).toEqual([expect.objectContaining({ network: wire })]);
  });
});
