import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createOmegaRuntimeAdapterManifest,
  OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
  omegaRuntimeAdapterManifestToJson,
  type OmegaRuntimeAdapterManifest
} from "@omega/core/runtime-adapters";

type JsonObject = Record<string, unknown>;

export interface NeutralRuntimeAdapterServer {
  readonly server: Server;
  readonly url: string;
  readonly statusUrl: string;
  readonly manifestUrl: string;
  readonly manifest: OmegaRuntimeAdapterManifest;
  close(): Promise<void>;
}

export interface NeutralRuntimeAdapterServerOptions {
  readonly port?: number;
  readonly adapterId?: string;
}

interface StoredInvocation {
  readonly id: string;
  readonly status: "succeeded";
  readonly output: string;
  readonly artifactRefs: readonly string[];
  readonly traceRefs: readonly string[];
  readonly metadata: JsonObject;
}

export async function startNeutralRuntimeAdapterServer(
  options: NeutralRuntimeAdapterServerOptions = {}
): Promise<NeutralRuntimeAdapterServer> {
  const adapterId = options.adapterId ?? "neutral_example_runtime";
  const invocations = new Map<string, StoredInvocation>();
  const server = createServer((request, response) => {
    void handleRequest(adapterId, invocations, request, response);
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const manifest = createManifest(adapterId, baseUrl);
  return {
    server,
    url: `${baseUrl}/invoke`,
    statusUrl: `${baseUrl}/status/{invocationId}`,
    manifestUrl: `${baseUrl}/manifest`,
    manifest,
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
    }
  };
}

function createManifest(adapterId: string, baseUrl: string): OmegaRuntimeAdapterManifest {
  return createOmegaRuntimeAdapterManifest({
    id: adapterId,
    name: "Neutral Example Runtime",
    kind: "workflow_runtime",
    summary: "Example provider-neutral runtime adapter for package authors.",
    adapterFamily: "neutral-example",
    version: "0.1.0",
    endpoint: `${baseUrl}/invoke`,
    statusEndpoint: `${baseUrl}/status/{invocationId}`,
    runtimeProtocols: ["omega", "webhook"],
    modalities: ["text", "event"],
    capabilities: ["workflow_run", "tool_call", "trace_export", "eval_export", "secret_binding", "rollback"],
    requiredCredentialRefs: ["credential:neutral-example-runtime"],
    requiredSecretRefs: ["secret:neutral-example-runtime-token"],
    evidenceRefs: ["eval:neutral-example-smoke"],
    policyRefs: ["policy:runtime-adapter-promotion"],
    tags: ["example", "runtime-adapter"],
    metadata: {
      packageBoundary: "provider packages translate external runtimes into this neutral manifest shape"
    }
  });
}

async function handleRequest(
  adapterId: string,
  invocations: Map<string, StoredInvocation>,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  if (request.headers.origin !== undefined) {
    // Only browsers send it, and only Omega calls this server: no website may start a run.
    sendJson(response, 403, { status: "failed", output: "Not for web pages." });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/manifest") {
    sendJson(response, 200, omegaRuntimeAdapterManifestToJson(createManifest(adapterId, originFromRequest(request))));
    return;
  }

  if (request.method === "POST" && url.pathname === "/invoke") {
    const body = await readJsonObject(request);
    if (body.protocol !== OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL || body.adapterId !== adapterId || !isJsonObject(body.invocation)) {
      sendJson(response, 400, { status: "failed", output: "Invalid Omega runtime adapter packet." });
      return;
    }

    const invocation = body.invocation;
    const id = typeof invocation.id === "string" ? invocation.id : `runtime_invocation_${randomUUID()}`;
    const objective = typeof invocation.objective === "string" ? invocation.objective : "unknown objective";
    const stored: StoredInvocation = {
      id,
      status: "succeeded",
      output: `neutral adapter completed: ${objective}`,
      artifactRefs: [`artifact:${id}:summary`],
      traceRefs: [`trace:${id}`],
      metadata: {
        adapterId,
        operation: typeof invocation.operation === "string" ? invocation.operation : "unknown",
        resolvedValuesPersisted: false
      }
    };
    invocations.set(id, stored);
    sendJson(response, 200, stored);
    return;
  }

  if ((request.method === "GET" || request.method === "POST") && url.pathname.startsWith("/status/")) {
    const id = decodeURIComponent(url.pathname.slice("/status/".length));
    const stored = invocations.get(id);
    if (stored === undefined) {
      sendJson(response, 404, { status: "failed", output: `Invocation not found: ${id}` });
      return;
    }
    sendJson(response, 200, stored);
    return;
  }

  sendJson(response, 404, { error: "not_found" });
}

function originFromRequest(request: IncomingMessage): string {
  return `http://${request.headers.host ?? "127.0.0.1"}`;
}

async function readJsonObject(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function sendJson(response: ServerResponse, statusCode: number, body: JsonObject): void {
  response.writeHead(statusCode, { "content-type": "application/json" });
  response.end(`${JSON.stringify(body, null, 2)}\n`);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = process.env.PORT !== undefined ? Number(process.env.PORT) : undefined;
  const running = await startNeutralRuntimeAdapterServer({ ...(Number.isFinite(port) ? { port } : {}) });
  console.log(JSON.stringify({
    url: running.url,
    statusUrl: running.statusUrl,
    manifestUrl: running.manifestUrl,
    manifest: omegaRuntimeAdapterManifestToJson(running.manifest)
  }, null, 2));
}
