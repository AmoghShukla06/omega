import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { mintServeToken } from "../serve/token.js";
import { bundleProject } from "./bundle.js";
import { DeploymentClient } from "./client.js";
import {
  ControlPlaneError,
  deploymentIdempotencyKey,
  deploymentRequest,
  deploySizeRefusal,
  deployToControlPlane,
  SECRET_NAME_PREFIXES_REFUSED,
  SECRET_NAMES_REFUSED,
} from "./control-plane.js";

/** The shared refused-names list's sha256; the control plane's test pins the same bytes. */
const REFUSED_NAMES_SHA256 = "d9a8eef922cb9915c47837ad85f64992a414467fdc2ac7ce537b964cb8e26286";
import {
  controlPlaneBase,
  DeployProtocolError,
  type DeploymentCreateRequest,
  type DeploymentView,
} from "./protocol.js";
import { readTar } from "./tar.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

/** A loopback control plane that checks what it is sent and walks a deployment through the given statuses. */
async function controlPlane(
  statuses: readonly DeploymentView["status"][],
  token: string,
  answer: (seen: Seen) => { status: number; body: unknown } | undefined = () => undefined,
) {
  const seen: Seen[] = [];
  let step = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const record = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      seen.push(record);
      const forced = answer(record);
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (forced !== undefined) {
        reply(forced.status, forced.body);
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        reply(401, { error: { code: "unauthorized", message: "bad token" } });
        return;
      }
      const view = (status: DeploymentView["status"]) => ({
        id: "dep_1",
        name: "serve-fixture",
        revision: 1,
        status,
        url: status === "live" ? "https://serve-fixture.example" : null,
        studioUrl: status === "live" ? "https://studio.example/d/dep_1" : null,
        message: status === "failed" ? "image build failed" : null,
      });
      if (req.method === "POST") {
        reply(202, view(statuses[0]!));
        return;
      }
      step = Math.min(step + 1, statuses.length - 1);
      reply(200, view(statuses[step]!));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/omega`, seen };
}

describe("deployToControlPlane", () => {
  it("posts the bundle with the token and an idempotency key, then polls until live", async () => {
    const token = mintServeToken();
    const cp = await controlPlane(["queued", "building", "deploying", "live"], token);
    const bundle = bundleProject(FIXTURE);
    const statuses: string[] = [];
    const view = await deployToControlPlane({
      baseUrl: cp.url,
      token,
      name: "serve-fixture",
      bundle,
      env: { SERVE_FIXTURE_GREETING: "hi" },
      secretRefs: ["SERVE_FIXTURE_SECRET"],
      studio: true,
      pollMs: 5,
      onStatus: (item) => statuses.push(item.status),
    });
    expect(view).toMatchObject({
      status: "live",
      url: "https://serve-fixture.example",
      studioUrl: "https://studio.example/d/dep_1",
    });
    expect(statuses).toEqual(["queued", "building", "deploying", "live"]);
    const post = cp.seen[0]!;
    expect(post.method).toBe("POST");
    expect(post.url).toBe("/omega/workspace/deployments");
    expect(post.headers["idempotency-key"]).toMatch(/^omega-deploy-[0-9a-f]{40}$/);
    const request = JSON.parse(post.body) as DeploymentCreateRequest;
    expect(request).toMatchObject({
      protocol: "omega-deploy/1",
      kind: "project",
      name: "serve-fixture",
      env: { SERVE_FIXTURE_GREETING: "hi" },
      secretRefs: ["SERVE_FIXTURE_SECRET"],
      serve: { studio: true },
    });
    const archive = Buffer.from(request.bundle.data, "base64");
    expect(createHash("sha256").update(archive).digest("hex")).toBe(request.bundle.sha256);
    expect(readTar(gunzipSync(archive)).map((file) => file.path)).toContain("omega.studio.json");
    expect(
      cp.seen
        .slice(1)
        .every(
          (item) => item.method === "GET" && item.url === "/omega/workspace/deployments/dep_1",
        ),
    ).toBe(true);
  });

  it("delivers the create-only access token before status callbacks and polling without adding it to views", async () => {
    const accessToken = "synthetic-create-only-token";
    const events: string[] = [];
    const statuses: DeploymentView[] = [];
    const options = {
      baseUrl: "https://deploy.example",
      token: "synthetic-control-token",
      name: "serve-fixture",
      bundle: bundleProject(FIXTURE),
      pollMs: 1,
      onAccessToken: (value: string) => {
        expect(value === accessToken).toBe(true);
        events.push("token");
      },
      onStatus: (value: DeploymentView) => {
        statuses.push(value);
        events.push(value.status);
      },
      fetch: async (_input: string, init: RequestInit) => {
        const post = init.method === "POST";
        events.push(post ? "POST" : "GET");
        return new Response(
          JSON.stringify({
            id: "d1",
            name: "serve-fixture",
            revision: 1,
            status: post ? "building" : "live",
            accessToken: post ? accessToken : "synthetic-poll-token",
          }),
        );
      },
    };
    const view = await deployToControlPlane(options);
    expect(events).toEqual(["POST", "token", "building", "GET", "live"]);
    expect(JSON.stringify([view, ...statuses]).includes(accessToken)).toBe(false);
    expect(view).not.toHaveProperty("accessToken");
  });

  it("delivers a 201 credential and raw id before strict view parsing can fail", async () => {
    let consumed = false;
    let identity: string | undefined;
    await expect(
      deployToControlPlane({
        baseUrl: "https://deploy.example",
        token: "synthetic-control-token",
        name: "serve-fixture",
        bundle: bundleProject(FIXTURE),
        onAccessToken: (value: string, id?: string) => {
          consumed = value === "synthetic-create-only-token";
          identity = id;
        },
        fetch: async () =>
          new Response(
            JSON.stringify({
              id: "dep_1",
              status: "future-status",
              accessToken: "synthetic-create-only-token",
            }),
            { status: 201 },
          ),
      }),
    ).rejects.toThrow();
    expect(consumed).toBe(true);
    expect(identity).toBe("dep_1");
  });

  it("does not poll if the one-time token consumer cannot persist the credential", async () => {
    let calls = 0;
    const options = {
      baseUrl: "https://deploy.example",
      token: "synthetic-control-token",
      name: "serve-fixture",
      bundle: bundleProject(FIXTURE),
      onAccessToken: () => {
        throw new Error("token storage refused");
      },
      fetch: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            id: "d1",
            name: "serve-fixture",
            revision: 1,
            status: "live",
            accessToken: "synthetic-token",
          }),
        );
      },
    };
    await expect(deployToControlPlane(options)).rejects.toThrow("token storage refused");
    expect(calls).toBe(1);
  });

  it("uses the same idempotency key for the same deploy, and a new one when what is deployed changes", () => {
    const bundle = bundleProject(FIXTURE);
    const base = deploymentRequest({
      name: "serve-fixture",
      bundle,
      env: { A: "1" },
      secretRefs: ["S"],
    });
    expect(
      deploymentIdempotencyKey(
        deploymentRequest({ name: "serve-fixture", bundle, env: { A: "1" }, secretRefs: ["S"] }),
      ),
    ).toBe(deploymentIdempotencyKey(base));
    expect(
      deploymentIdempotencyKey(
        deploymentRequest({ name: "serve-fixture", bundle, env: { A: "2" }, secretRefs: ["S"] }),
      ),
    ).not.toBe(deploymentIdempotencyKey(base));
    expect(() => deploymentRequest({ name: "Not A Name", bundle })).toThrow("must match");
    expect(() => deploymentRequest({ name: "ok", bundle, secretRefs: ["bad name"] })).toThrow(
      "not an environment variable name",
    );
  });

  it("a hosted deployment with studio false starts with OMEGA_SERVE_NO_STUDIO=1 and no --no-studio flag", () => {
    const bundle = bundleProject(FIXTURE);
    const off = deploymentRequest({
      name: "serve-fixture",
      bundle,
      env: { A: "1" },
      studio: false,
    });
    expect(off.env).toEqual({ A: "1", OMEGA_SERVE_NO_STUDIO: "1" });
    expect(off.serve).toEqual({ studio: false });
    expect(JSON.stringify(off)).not.toContain("--no-studio");
    expect(
      deploymentRequest({ name: "serve-fixture", bundle, env: { A: "1" }, studio: true }).env,
    ).toEqual({ A: "1" });
  });

  it("preserves ordinary idempotency bytes, ordering and image discrimination", () => {
    const bundle = bundleProject(FIXTURE);
    const options = {
      name: "serve-fixture",
      bundle,
      env: { Z: "last", A: 'quoted"\nvalue' },
      secretRefs: ["Z_REF", "A_REF", "Z_REF"],
      studio: true,
    };
    const request = deploymentRequest(options);
    const material = JSON.stringify([
      "serve-fixture",
      bundle.contentSha256,
      [
        ["A", 'quoted"\nvalue'],
        ["Z", "last"],
      ],
      ["A_REF", "Z_REF"],
      { studio: true },
    ]);
    const key = (text: string) =>
      `omega-deploy-${createHash("sha256").update(text).digest("hex").slice(0, 40)}`;
    expect(deploymentIdempotencyKey(request)).toBe(key(material));
    expect(
      deploymentIdempotencyKey(
        deploymentRequest({
          ...options,
          env: { A: 'quoted"\nvalue', Z: "last" },
          secretRefs: ["A_REF", "Z_REF"],
        }),
      ),
    ).toBe(key(material));
    expect(deploymentIdempotencyKey(deploymentRequest({ ...options, studio: false }))).not.toBe(
      key(material),
    );
    const image = `registry.example/bridge@sha256:${"a".repeat(64)}`;
    const imageRequest = deploymentRequest({ ...options, image });
    expect(deploymentIdempotencyKey(imageRequest)).toBe(
      key(`${material.slice(0, -1)},${JSON.stringify(image)}]`),
    );
    expect(deploymentIdempotencyKey(imageRequest)).not.toBe(key(material));
    expect(
      deploymentIdempotencyKey(
        deploymentRequest({
          ...options,
          image: `registry.example/bridge@sha256:${"b".repeat(64)}`,
        }),
      ),
    ).not.toBe(deploymentIdempotencyKey(imageRequest));
  });

  it("reports a failed deployment with the control plane's reason", async () => {
    const token = mintServeToken();
    const cp = await controlPlane(["queued", "failed"], token);
    await expect(
      deployToControlPlane({
        baseUrl: cp.url,
        token,
        name: "serve-fixture",
        bundle: bundleProject(FIXTURE),
        pollMs: 5,
      }),
    ).rejects.toThrow("revision 1 failed: image build failed");
  });

  it("says when the token is refused, and never sends to plain http beyond this machine", async () => {
    const cp = await controlPlane(["live"], mintServeToken());
    const refused = deployToControlPlane({
      baseUrl: cp.url,
      token: mintServeToken(),
      name: "serve-fixture",
      bundle: bundleProject(FIXTURE),
    });
    await expect(refused).rejects.toBeInstanceOf(ControlPlaneError);
    await expect(refused).rejects.toThrow(
      /refused the deploy \(401\): bad token\. Check the token in --token-file/,
    );
    expect(() => controlPlaneBase("http://deploy.example.com")).toThrow("must use https");
    expect(controlPlaneBase("https://deploy.example.com/api/").href).toBe(
      "https://deploy.example.com/api",
    );
    expect(() => controlPlaneBase("https://user:pw@deploy.example.com")).toThrow(
      "without credentials",
    );
  });

  it("accepts plain http for loopback addresses only", () => {
    for (const base of [
      "http://127.0.0.1.example.com",
      "http://127.0.0.1.nip.io:8080/omega",
      "http://127.example.com",
      "http://localhost.example.com",
      "http://localhost.",
      "http://[::ffff:127.0.0.1]",
      "http://0.0.0.0",
    ]) {
      expect(() => controlPlaneBase(base), base).toThrow("must use https");
    }
    // The URL parser folds short and hex IPv4 forms and a trailing dot to 127.0.0.1 before the check.
    for (const base of [
      "http://127.0.0.1:9",
      "http://127.1.2.3:9",
      "http://LOCALHOST:9",
      "http://[::1]:9/omega",
      "http://127.1:9",
      "http://0x7f.0.0.1:9",
      "http://127.0.0.1.:9",
    ]) {
      expect(controlPlaneBase(base).protocol, base).toBe("http:");
    }
    expect(() => controlPlaneBase("http://user@127.0.0.1:9")).toThrow("without credentials");
  });

  it("refuses an answer that is not a deployment", async () => {
    const token = mintServeToken();
    const cp = await controlPlane(["live"], token, () => ({
      status: 201,
      body: { id: "x", status: "done" },
    }));
    await expect(
      deployToControlPlane({
        baseUrl: cp.url,
        token,
        name: "serve-fixture",
        bundle: bundleProject(FIXTURE),
      }),
    ).rejects.toThrow(/no name|status "done"/);
  });

  it("a body that outlives the request's timeout is an unanswered request, not an invalid deployment response", async () => {
    // DeploymentClient bounds each request, its answer included, with AbortSignal.timeout. This answer sends its first
    // bytes and then nothing until that signal fires; its body then fails with the signal's reason, as fetch's body does.
    const stalled = async (_input: string, init: RequestInit) => {
      const signal = init.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":"dep_1",'));
            if (signal)
              signal.addEventListener(
                "abort",
                () => {
                  controller.error(signal.reason);
                },
                { once: true },
              );
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    };
    const slow = new DeploymentClient({
      baseUrl: "https://deploy.example",
      token: "synthetic-control-token",
      timeoutMs: 20,
      fetch: stalled,
    });
    const timedOut = await slow
      .create({ name: "serve-fixture", bundle: bundleProject(FIXTURE) })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(timedOut).toBeInstanceOf(ControlPlaneError);
    expect((timedOut as Error).message).toBe(
      "The control plane at https://deploy.example did not answer the deploy request (network error, redirect or timeout).",
    );
    // A body that is not a deployment, read before any timeout, is still an invalid deployment response.
    const garbled = new DeploymentClient({
      baseUrl: "https://deploy.example",
      token: "synthetic-control-token",
      timeoutMs: 5_000,
      fetch: async () =>
        new Response("<html>not a deployment</html>", {
          status: 202,
          headers: { "content-type": "text/html" },
        }),
    });
    const invalid = await garbled
      .create({ name: "serve-fixture", bundle: bundleProject(FIXTURE) })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(invalid).toBeInstanceOf(DeployProtocolError);
    expect((invalid as Error).message).toBe(
      "The control plane returned an invalid deployment response.",
    );
  });
});

describe("deployToControlPlane: a request the control plane leaves unanswered", () => {
  const options = {
    baseUrl: "https://deploy.example",
    token: "synthetic-control-token",
    name: "serve-fixture",
    pollMs: 1,
  };
  const building = () =>
    new Response(
      JSON.stringify({
        id: "dep_1",
        name: "serve-fixture",
        revision: 1,
        status: "building",
        url: null,
        studioUrl: null,
        message: null,
      }),
      { status: 202, headers: { "content-type": "application/json" } },
    );
  /** An answer whose body sends its first bytes, then fails as fetch's body does when the request's own signal fires. */
  const cutOff = (name: "AbortError" | "TimeoutError") =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"dep_1",'));
          queueMicrotask(() => {
            controller.error(new DOMException("The request's signal fired.", name));
          });
        },
      }),
      { status: 202, headers: { "content-type": "application/json" } },
    );
  const outcome = (deploy: Promise<unknown>) =>
    deploy.then(
      () => undefined,
      (error: unknown) => error,
    );

  it("names a redirect among the reasons when the deploy request gets no answer", async () => {
    const error = await outcome(
      deployToControlPlane({
        ...options,
        bundle: bundleProject(FIXTURE),
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }),
    );
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect((error as Error).message).toBe(
      "The control plane at https://deploy.example did not answer the deploy request (network error, redirect or timeout).",
    );
    expect(error).toMatchObject({ timedOut: false });
  });

  it("names a redirect among the reasons when a status request gets no answer", async () => {
    const error = await outcome(
      deployToControlPlane({
        ...options,
        bundle: bundleProject(FIXTURE),
        fetch: async (_input: string, init: RequestInit) => {
          if (init.method === "POST") return building();
          throw new TypeError("fetch failed");
        },
      }),
    );
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect((error as Error).message).toBe(
      "The control plane at https://deploy.example did not answer the status request (network error, redirect or timeout).",
    );
  });

  it.each(["AbortError", "TimeoutError"] as const)(
    "a deploy answer whose body read fails with %s is an unanswered request, not an invalid response",
    async (name) => {
      const error = await outcome(
        deployToControlPlane({
          ...options,
          bundle: bundleProject(FIXTURE),
          fetch: async () => cutOff(name),
        }),
      );
      expect(error).toBeInstanceOf(ControlPlaneError);
      expect(error).not.toBeInstanceOf(DeployProtocolError);
      expect((error as Error).message).toBe(
        "The control plane at https://deploy.example did not answer the deploy request (network error, redirect or timeout).",
      );
      expect(error).toMatchObject({ timedOut: false });
    },
  );

  it("a status answer whose body read fails with TimeoutError is an unanswered status request", async () => {
    const error = await outcome(
      deployToControlPlane({
        ...options,
        bundle: bundleProject(FIXTURE),
        fetch: async (_input: string, init: RequestInit) =>
          init.method === "POST" ? building() : cutOff("TimeoutError"),
      }),
    );
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect((error as Error).message).toBe(
      "The control plane at https://deploy.example did not answer the status request (network error, redirect or timeout).",
    );
  });

  it("a body read that fails for any other reason is still an invalid deployment response", async () => {
    const failing = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":'));
            queueMicrotask(() => {
              controller.error(new Error("synthetic-stream-failure"));
            });
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    const error = await outcome(
      deployToControlPlane({
        ...options,
        bundle: bundleProject(FIXTURE),
        fetch: async () => failing(),
      }),
    );
    expect(error).toBeInstanceOf(DeployProtocolError);
    expect((error as Error).message).toBe(
      "The control plane returned an invalid deployment response.",
    );
  });

  it("a body the deploy's own deadline cuts off is the deadline's timeout, not an unanswered request", async () => {
    // The deadline aborts the read with an AbortError too; the caller is told the deployment was not confirmed in time.
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"id":"dep_1",'));
          },
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    const error = await outcome(
      deployToControlPlane({
        ...options,
        bundle: bundleProject(FIXTURE),
        timeoutMs: 50,
        fetch: async () => stalled(),
      }),
    );
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({ timedOut: true });
    expect((error as Error).message).toBe(
      "The control plane did not confirm deployment before the timeout. Check deployment status before retrying.",
    );
  });
});

describe("deployment secrets on the create request", () => {
  const SECRET_A = "synthetic-cp-alpha-1",
    SECRET_B = "synthetic-cp-beta-2";
  const bundle = bundleProject(FIXTURE);
  const make = (extra: Record<string, unknown> = {}) =>
    deploymentRequest({
      name: "serve-fixture",
      bundle,
      env: { MODE: "fast" },
      secretRefs: ["REF_ONE"],
      ...extra,
    });

  it("serializes to the shared wire fixture byte for byte, apart from the bundle the control plane checks itself", () => {
    // fixtures/deploy-secrets-create-request.v1.json is the same bytes the control plane's own test validates against its
    // OpenAPI schema and sends through the create route (it swaps only `bundle`); both sides pin its sha256.
    const file = fileURLToPath(
      new URL("../../fixtures/deploy-secrets-create-request.v1.json", import.meta.url),
    );
    const bytes = readFileSync(file);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "39edc4d46a9976798d4fa521420b1e13d84429ef98f2fae88bc3769c1a304e42",
    );
    const fixture = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const request = deploymentRequest({
      name: "demo",
      bundle,
      env: { MODE: "fast" },
      secretRefs: ["STORED_NAME"],
      secrets: { SYNTHETIC_ALPHA: SECRET_A, SYNTHETIC_BETA: SECRET_B },
      studio: true,
    }) as unknown as Record<string, unknown>;
    expect(`${JSON.stringify({ ...request, bundle: fixture.bundle })}\n`).toBe(
      bytes.toString("utf8"),
    );
  });

  it("refuses every name and prefix in the shared refused-names list, the same file the control plane's own test reads", () => {
    const file = fileURLToPath(
      new URL("../../fixtures/deploy-secret-names-refused.v1.json", import.meta.url),
    );
    const bytes = readFileSync(file);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(REFUSED_NAMES_SHA256);
    const list = JSON.parse(bytes.toString("utf8")) as { names: string[]; prefixes: string[] };
    expect([...SECRET_NAMES_REFUSED].sort()).toEqual(list.names);
    expect([...SECRET_NAME_PREFIXES_REFUSED].sort()).toEqual(list.prefixes);
    for (const name of [...list.names, ...list.prefixes.map((prefix) => `${prefix}ANY`)]) {
      expect(() => make({ secrets: { [name]: SECRET_A } }), name).toThrow(DeployProtocolError);
    }
  });

  it("refuses what the control plane refuses, naming keys only: a name that is not upper-case or is reserved, an empty or NUL value, and the size caps", () => {
    for (const name of [
      "lower_case",
      "Mixed_Case",
      "PATH",
      "NODE_OPTIONS",
      "OMEGA_ANYTHING",
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      `A${"B".repeat(128)}`,
    ]) {
      expect(() => make({ secrets: { [name]: SECRET_A } }), name).toThrow(DeployProtocolError);
    }
    expect(() => make({ secrets: { SYNTHETIC_EMPTY: "" } })).toThrow("SYNTHETIC_EMPTY");
    expect(() => make({ secrets: { SYNTHETIC_NUL: "synthetic\u0000value" } })).toThrow(
      "SYNTHETIC_NUL",
    );
    expect(() => make({ secrets: { SYNTHETIC_BIG: "é".repeat(8193) } })).toThrow("SYNTHETIC_BIG"); // 16386 UTF-8 bytes, 8193 characters
    expect(make({ secrets: { SYNTHETIC_FITS: "x".repeat(16384) } })).toBeDefined();
    const many = Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => [`SYNTHETIC_PART_${i}`, "x".repeat(16384)]),
    );
    expect(() => make({ secrets: many })).toThrow("262144");
    let message = "";
    try {
      make({ secrets: { SYNTHETIC_NUL: "synthetic-secret-in-a-message\u0000" } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain("synthetic-secret-in-a-message");
  });

  it("puts secrets at the top level beside env and secretRefs, only when there are some", () => {
    const withSecrets = make({
      secrets: { SYNTHETIC_ALPHA: SECRET_A, SYNTHETIC_BETA: SECRET_B },
    }) as unknown as Record<string, unknown>;
    expect(withSecrets.secrets).toEqual({ SYNTHETIC_ALPHA: SECRET_A, SYNTHETIC_BETA: SECRET_B });
    expect(withSecrets.env).toEqual({ MODE: "fast" });
    expect(withSecrets.secretRefs).toEqual(["REF_ONE"]);
    expect(Object.hasOwn(make(), "secrets")).toBe(false);
    expect(Object.hasOwn(make({ secrets: {} }), "secrets")).toBe(false);
  });

  it("refuses a bad name, more than 64 names together and a name that is both a setting and a secret, without printing a value", () => {
    const refused = (extra: Record<string, unknown>): string => {
      try {
        make(extra);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a refusal");
    };
    expect(refused({ secrets: { "bad name": SECRET_A } })).not.toContain(SECRET_A);
    expect(refused({ secrets: { "1BAD": SECRET_A } })).toContain(
      "not an environment variable name",
    );
    const many: Record<string, string> = {};
    for (let index = 0; index < 64; index++) many[`SYNTHETIC_NAME_${index}`] = SECRET_A;
    // 64 secrets plus the one reference is 65 together.
    const message = refused({ secrets: many });
    expect(message).toContain("64");
    expect(message).not.toContain(SECRET_A);
    expect(() =>
      make({ secrets: Object.fromEntries(Object.entries(many).slice(1)) }),
    ).not.toThrow();
    const both = refused({ secrets: { MODE: SECRET_A } });
    expect(both).toContain("MODE");
    expect(both).not.toContain(SECRET_A);
  });

  it("adds a random nonce to the key when secrets are present, never a value", () => {
    const one = make({ secrets: { SYNTHETIC_ALPHA: SECRET_A } });
    const same = make({ secrets: { SYNTHETIC_ALPHA: SECRET_A } });
    expect(deploymentIdempotencyKey(one)).not.toBe(deploymentIdempotencyKey(same));
    expect(deploymentIdempotencyKey(one, "nonce-one")).toBe(
      deploymentIdempotencyKey(same, "nonce-one"),
    );
    expect(deploymentIdempotencyKey(one, "nonce-one")).not.toBe(
      deploymentIdempotencyKey(one, "nonce-two"),
    );
    // Only the value changes: with one nonce the key does not move, so no byte of it derives from the value.
    const changed = make({ secrets: { SYNTHETIC_ALPHA: SECRET_B } });
    expect(deploymentIdempotencyKey(changed, "nonce-one")).toBe(
      deploymentIdempotencyKey(one, "nonce-one"),
    );
    expect(deploymentIdempotencyKey(one, "nonce-one")).toMatch(/^omega-deploy-[0-9a-f]{40}$/);
  });

  it("keeps today's key when there are no secrets, whatever nonce is offered", () => {
    const plain = make();
    expect(deploymentIdempotencyKey(plain)).toBe(deploymentIdempotencyKey(make()));
    expect(deploymentIdempotencyKey(plain, "nonce-one")).toBe(deploymentIdempotencyKey(plain));
    expect(deploymentIdempotencyKey(make({ secrets: {} }))).toBe(deploymentIdempotencyKey(plain));
  });

  it("sends secrets in the create body with one nonce-bearing key per call, and nothing readable in headers or URL", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(
        JSON.stringify({ id: "d1", name: "serve-fixture", revision: 1, status: "live" }),
      );
    };
    const run = () =>
      deployToControlPlane({
        baseUrl: "https://cp.example",
        token: "synthetic-management-token",
        name: "serve-fixture",
        bundle,
        env: { MODE: "fast" },
        secrets: { SYNTHETIC_ALPHA: SECRET_A },
        fetch,
      });
    await run();
    await run();
    expect(seen).toHaveLength(2);
    const bodies = seen.map(
      (item) => JSON.parse(String(item.init.body)) as Record<string, unknown>,
    );
    expect(bodies[0]!.secrets).toEqual({ SYNTHETIC_ALPHA: SECRET_A });
    expect(bodies[0]!.env).toEqual({ MODE: "fast" });
    const keys = seen.map(
      (item) => (item.init.headers as Record<string, string>)["idempotency-key"],
    );
    expect(keys[0]).not.toBe(keys[1]);
    for (const item of seen) {
      expect(item.url).not.toContain(SECRET_A);
      expect(JSON.stringify(item.init.headers)).not.toContain(SECRET_A);
    }
  });

  it("a deploy with no secrets sends no secrets field and today's key", async () => {
    const seen: RequestInit[] = [];
    const fetch = async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response(
        JSON.stringify({ id: "d1", name: "serve-fixture", revision: 1, status: "live" }),
      );
    };
    await deployToControlPlane({
      baseUrl: "https://cp.example",
      token: "synthetic-management-token",
      name: "serve-fixture",
      bundle,
      env: { MODE: "fast" },
      fetch,
    });
    expect(Object.hasOwn(JSON.parse(String(seen[0]!.body)) as object, "secrets")).toBe(false);
    expect((seen[0]!.headers as Record<string, string>)["idempotency-key"]).toBe(
      deploymentIdempotencyKey(
        deploymentRequest({ name: "serve-fixture", bundle, env: { MODE: "fast" } }),
      ),
    );
  });
});

describe("control-plane deploy: GPU sizes and gpu_unsupported refusal", () => {
  it("validates GPU sizes in deploymentRequest, includes size in idempotency key, and surfaces gpu_unsupported clearly", async () => {
    const fixtureDir = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
    const bundle = bundleProject(fixtureDir);
    const reqGpu = deploymentRequest({ name: "gpu-agent", bundle, size: "gpu-t4" });
    const reqCpu = deploymentRequest({ name: "gpu-agent", bundle, size: "small" });
    expect(reqGpu.size).toBe("gpu-t4");
    expect(deploymentIdempotencyKey(reqGpu)).not.toBe(deploymentIdempotencyKey(reqCpu));
    expect(() => deploymentRequest({ name: "gpu-agent", bundle, size: "gpu-nope" })).toThrow(
      "Deployment size must be one of",
    );

    let caught: unknown;
    try {
      await deployToControlPlane({
        baseUrl: "https://cp.example/omega",
        token: "test-token",
        name: "gpu-agent",
        bundle,
        size: "gpu-t4",
        fetch: async () =>
          new Response(JSON.stringify({ error: { code: "gpu_unsupported", message: "no gpu" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ControlPlaneError);
    expect((caught as ControlPlaneError).message).toContain("gpu_unsupported");
    expect((caught as ControlPlaneError).message).toContain("gpu-t4");
    expect((caught as ControlPlaneError).message).toContain("never fall back to CPU");
    expect(deploySizeRefusal(caught)).toEqual({ code: "gpu_unsupported", size: "gpu-t4" });
  });
});
