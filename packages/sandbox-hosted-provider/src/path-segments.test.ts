import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDaytonaBackend } from "./daytona.js";
import { createE2BBackend } from "./e2b.js";
import { createModalBackend } from "./modal.js";
import { createOmegaHostedBackend } from "./omega.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so it is refused before any request.
const BAD = ["", ".", ".."];
const RUN = { command: "true", timeoutSec: 1, timeoutMs: 1000, maxOutputBytes: 1000 };
const BYTES = new Uint8Array([1]);
const BACKENDS = {
  omega: createOmegaHostedBackend,
  modal: createModalBackend,
  daytona: createDaytonaBackend,
  e2b: createE2BBackend,
} as const;
type Service = keyof typeof BACKENDS;

/** Each method, its arguments and the requests they make; "id-1" and "id-2" stand for the caller's ids. */
const ROWS: ReadonlyArray<readonly [Service, string, readonly unknown[], readonly string[]]> = [
  ["omega", "run", ["id-1", RUN], ["POST /workspace/sandboxes/id-1/exec"]],
  ["omega", "runStreaming", ["id-1", RUN], ["POST /workspace/sandboxes/id-1/exec"]],
  ["omega", "writeFile", ["id-1", "id-2", "x"], ["PUT /workspace/sandboxes/id-1/files/id-2"]],
  ["omega", "readFile", ["id-1", "id-2"], ["GET /workspace/sandboxes/id-1/files/id-2"]],
  ["omega", "remove", ["id-1"], ["DELETE /workspace/sandboxes/id-1"]],
  ["omega", "getInfo", ["id-1"], ["GET /workspace/sandboxes/id-1"]],
  ["omega", "pause", ["id-1"], ["POST /workspace/sandboxes/id-1/pause"]],
  ["omega", "hibernate", ["id-1"], ["POST /workspace/sandboxes/id-1/hibernate"]],
  ["omega", "resume", ["id-1"], ["POST /workspace/sandboxes/id-1/resume"]],
  ["omega", "snapshot", ["id-1"], ["POST /workspace/sandboxes/id-1/snapshots"]],
  ["omega", "listSnapshots", ["id-1"], ["GET /workspace/sandboxes/id-1/snapshots"]],
  [
    "omega",
    "restoreSnapshot",
    ["id-1", "id-2"],
    ["POST /workspace/sandboxes/id-1/snapshots/id-2/restore"],
  ],
  [
    "omega",
    "fork",
    ["id-1", { snapshotId: "id-2" }],
    ["POST /workspace/sandboxes/id-1/snapshots/id-2/restore"],
  ],
  [
    "omega",
    "getPreviewUrl",
    ["id-1", "id-2"],
    [
      "GET /workspace/sandboxes/id-1/services",
      "POST /workspace/sandboxes/id-1/services/id-2/preview-token",
    ],
  ],
  ["omega", "getMetrics", ["id-1"], ["GET /workspace/sandboxes/id-1/metrics"]],
  ["omega", "runCode", ["id-1"], ["POST /workspace/sandboxes/id-1/code"]],
  ["omega", "listPorts", ["id-1"], ["GET /workspace/sandboxes/id-1/services"]],
  [
    "omega",
    "exposePort",
    ["id-1", "id-2"],
    [
      "POST /workspace/sandboxes/id-1/services",
      "POST /workspace/sandboxes/id-1/services/port-id-2/preview-token",
    ],
  ],
  [
    "omega",
    "generateDownloadUrl",
    ["id-1", "a.txt"],
    ["POST /workspace/sandboxes/id-1/files/download-url"],
  ],
  ["omega", "startProcess", ["id-1"], ["POST /workspace/sandboxes/id-1/exec"]],
  ["omega", "listProcesses", ["id-1"], ["GET /workspace/sandboxes/id-1/processes"]],
  [
    "omega",
    "getProcessLogs",
    ["id-1", "id-2"],
    ["GET /workspace/sandboxes/id-1/processes/id-2/logs"],
  ],
  [
    "omega",
    "stopProcess",
    ["id-1", "id-2"],
    ["POST /workspace/sandboxes/id-1/processes/id-2/signal"],
  ],
  [
    "omega",
    "writeProcessStdin",
    ["id-1", "id-2"],
    ["POST /workspace/sandboxes/id-1/processes/id-2/stdin"],
  ],
  ["omega", "getAuthProxyRules", ["id-1"], ["GET /workspace/sandboxes/id-1/auth-proxy"]],
  ["omega", "setAuthProxyRules", ["id-1"], ["PUT /workspace/sandboxes/id-1/auth-proxy"]],
  [
    "omega",
    "authProxyRequest",
    ["id-1", { url: "https://api.example.test/" }],
    ["POST /workspace/sandboxes/id-1/auth-proxy/forward"],
  ],
  ["omega", "getImage", ["id-1"], ["GET /workspace/sandboxes/images/id-1"]],
  ["omega", "tagImage", ["id-1"], ["POST /workspace/sandboxes/images/id-1/tag"]],
  ["omega", "warmImage", ["id-1"], ["POST /workspace/sandboxes/images/id-1/warm"]],
  ["omega", "deleteImage", ["id-1"], ["DELETE /workspace/sandboxes/images/id-1"]],
  ["omega", "resize", ["id-1", { cpu: 1 }], ["POST /workspace/sandboxes/id-1/resize"]],
  ["modal", "run", ["id-1", RUN], ["POST /v1/sandboxes/id-1/exec"]],
  ["modal", "runStreaming", ["id-1", RUN], ["POST /v1/sandboxes/id-1/exec"]],
  ["modal", "writeFile", ["id-1"], ["PUT /v1/sandboxes/id-1/files"]],
  ["modal", "readFile", ["id-1"], ["GET /v1/sandboxes/id-1/files"]],
  ["modal", "remove", ["id-1"], ["DELETE /v1/sandboxes/id-1"]],
  ["modal", "getInfo", ["id-1"], ["GET /v1/sandboxes/id-1"]],
  ["modal", "snapshot", ["id-1"], ["POST /v1/sandboxes/id-1/snapshot"]],
  ["modal", "getPreviewUrl", ["id-1", "id-2"], ["GET /v1/sandboxes/id-1/tunnels/id-2"]],
  [
    "daytona",
    "run",
    ["id-1", RUN],
    ["GET /sandbox/id-1/toolbox-proxy-url", "POST /toolbox/id-1/process/execute"],
  ],
  [
    "daytona",
    "runStreaming",
    ["id-1", RUN],
    ["GET /sandbox/id-1/toolbox-proxy-url", "POST /toolbox/id-1/process/execute"],
  ],
  ["daytona", "getInfo", ["id-1"], ["GET /sandbox/id-1"]],
  ["daytona", "pause", ["id-1"], ["POST /sandbox/id-1/stop"]],
  ["daytona", "resume", ["id-1"], ["POST /sandbox/id-1/start"]],
  [
    "daytona",
    "writeFile",
    ["id-1", "a.txt", BYTES],
    ["GET /sandbox/id-1/toolbox-proxy-url", "POST /toolbox/id-1/files/upload-v2"],
  ],
  [
    "daytona",
    "readFile",
    ["id-1", "a.txt"],
    ["GET /sandbox/id-1/toolbox-proxy-url", "GET /toolbox/id-1/files/download"],
  ],
  ["daytona", "remove", ["id-1"], ["DELETE /sandbox/id-1"]],
  ["e2b", "getInfo", ["id-1"], ["GET /sandboxes/id-1"]],
  ["e2b", "pause", ["id-1"], ["POST /sandboxes/id-1/pause"]],
  ["e2b", "resume", ["id-1"], ["POST /sandboxes/id-1/resume"]],
  ["e2b", "remove", ["id-1"], ["DELETE /sandboxes/id-1"]],
];

function backend(
  service: Service,
  answer: (method: string, path: string) => unknown = () =>
    service === "daytona" ? { url: "https://toolbox.example.test/toolbox" } : {},
  extra: object = {},
) {
  const sent: string[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    const url = new URL(String((input as { url?: string }).url ?? input));
    sent.push(`${init?.method ?? "GET"} ${url.pathname}`);
    return Response.json(answer(init?.method ?? "GET", url.pathname));
  };
  const options = {
    apiKey: "test-key",
    tokenId: "test-id",
    tokenSecret: "test-secret",
    apiUrl: "https://sandbox.example.test",
    fetch,
    ...extra,
  };
  return {
    sent,
    methods: BACKENDS[service](options as never) as unknown as Record<
      string,
      (...args: readonly unknown[]) => Promise<unknown>
    >,
  };
}

/** `args` with one id replaced, wherever it is (a plain argument or a field). */
const withId = (args: readonly unknown[], from: string, to: string): unknown[] =>
  args.map((arg) =>
    arg === from
      ? to
      : arg instanceof Uint8Array || typeof arg !== "object"
        ? arg
        : (JSON.parse(JSON.stringify(arg), (_key, value: unknown) =>
            value === from ? to : value,
          ) as unknown),
  );

/** The answers are empty, so a method may still fail on them; only what it sent matters here. */
async function send(
  service: Service,
  method: string,
  args: readonly unknown[],
): Promise<{ sent: string[]; error: unknown }> {
  const { sent, methods } = backend(service);
  let error: unknown;
  try {
    await methods[method]!(...args);
  } catch (caught) {
    error = caught;
  }
  return { sent, error };
}

describe("ids in sandbox request paths", () => {
  it.each(ROWS)("%s %s keeps the path of a usable id", async (service, method, args, requests) => {
    expect((await send(service, method, args)).sent).toEqual(requests);
    expect((await send(service, method, withId(args, "id-1", "%2e%2e"))).sent[0]).toBe(
      requests[0]!.replace("id-1", "%252e%252e"),
    );
  });

  it.each(ROWS)(
    '%s %s refuses an empty, "." or ".." id',
    async (service, method, args, requests) => {
      const ids = [
        "id-1",
        ...(requests.some((request) => /\/id-2(?:\/|$)/.test(request)) ? ["id-2"] : []),
      ];
      for (const id of ids)
        for (const bad of BAD) {
          // An empty file path is the workspace root, and an empty process or service id is checked like any other.
          if (id === "id-2" && bad === "" && (method === "readFile" || method === "writeFile"))
            continue;
          const { sent, error } = await send(service, method, withId(args, id, bad));
          expect(
            sent.filter((request) => !requests.includes(request)),
            JSON.stringify(bad),
          ).toEqual([]);
          expect(sent, JSON.stringify(bad)).not.toContain(requests.at(-1));
          if (id === "id-1") expect(sent).toEqual([]);
          expect(error).toMatchObject({
            name: "HostedSandboxError",
            reason: "bad_request",
            service,
          });
        }
    },
  );

  it('resolves "." and ".." in a file path inside the workspace, and refuses a path outside it', async () => {
    const read = async (path: string) => (await send("omega", "readFile", ["id-1", path])).sent;
    expect(await read("src/./lib/../a b.txt")).toEqual([
      "GET /workspace/sandboxes/id-1/files/src/a%20b.txt",
    ]);
    for (const path of ["..", "../a", "a/../../b", "a/../../../../sandboxes/id-2", "a/..", "."])
      expect(await read(path), path).toEqual([]);
  });

  it('does not go on with a created sandbox whose id is "." or ".."', async () => {
    const created = async (service: Service, id: string, extra: object) => {
      const { sent, methods } = backend(
        service,
        (method, path) =>
          method === "POST"
            ? { id, state: "starting" }
            : path.endsWith("/toolbox-proxy-url")
              ? { url: "https://toolbox.example.test/toolbox" }
              : { state: "started" },
        extra,
      );
      await methods.create!().catch(() => undefined);
      return sent;
    };
    const rules = { authProxy: [{ host: "api.example.test" }] };
    expect(await created("omega", "id-1", rules)).toEqual([
      "POST /workspace/sandboxes",
      "PUT /workspace/sandboxes/id-1/auth-proxy",
    ]);
    expect(await created("daytona", "id-1", {})).toEqual([
      "POST /sandbox",
      "GET /sandbox/id-1",
      "GET /sandbox/id-1/toolbox-proxy-url",
    ]);
    for (const bad of [".", ".."]) {
      expect(await created("omega", bad, rules)).toEqual(["POST /workspace/sandboxes"]);
      expect(await created("daytona", bad, {})).toEqual(["POST /sandbox"]);
    }
  });
});

describe("request paths in the source", () => {
  /** Lines that may call `encodeURIComponent`: the segment helpers and query strings. A new request path uses a helper. */
  const ENCODERS: Readonly<Record<string, readonly RegExp[]>> = {
    "path-segment.ts": [
      /^return encodeURIComponent\(value\);$/,
      /^return parts\.map\(encodeURIComponent\)\.join\("\/"\);$/,
    ],
  };
  const QUERY = /[?&][A-Za-z]+=\$\{encodeURIComponent\(/g;

  /** Values that may follow a "/" in a template without a helper: parts of a file path, never of a request path. */
  const FILES: Readonly<Record<string, readonly string[]>> = {
    "chunked-transfer.ts": ["shq(basename)", "basename", "remoteSha", "localSha"],
    "client.ts": ["name"],
    "files.ts": ["shq(basename)", "basename"],
    "provider.ts": ["prefix"],
    "shell.ts": ["input", 'segments.join("/")'],
  };
  /**
   * Every line that puts a value after a "/" in a template, joins one to a string that ends in "/", or encodes one, outside
   * the segment helpers and query strings.
   */
  function unguarded(file: string, source: string): string[] {
    return source
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          !line.startsWith("//") &&
          !line.startsWith("*") &&
          (line.replace(QUERY, "").includes("encodeURIComponent") ||
            /["'`]\/[^"'`]*\/["'`]\s*\+/.test(line) ||
            [...line.matchAll(/(?<!:\/)\/\$\{([^}]*)\}/g)].some(
              ([, value]) =>
                !/^(?:pathSegment|filePathSegments)\(/.test(value!) &&
                !FILES[file]?.includes(value!),
            )),
      )
      .filter((line) => !(ENCODERS[file] ?? []).some((pattern) => pattern.test(line)))
      .map((line) => `${file}: ${line}`);
  }

  it("puts every id in a path through the segment helper", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(directory).filter(
      (file) => file.endsWith(".ts") && !/\.(?:test|fixture)\.ts$/.test(file),
    );
    expect(files).toContain("omega.ts");
    expect(
      files.flatMap((file) => unguarded(file, readFileSync(directory + file, "utf8"))),
    ).toEqual([]);
  });

  it("reports a path that skips the helper", () => {
    for (const line of [
      'await jsonCall("DELETE", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, "delete");',
      "const encoded = encodeURIComponent(sandboxId);",
      "const url = `${apiUrl}/v1/sandboxes/${encoded}`;",
      'const url = apiUrl + "/v1/sandboxes/" + encodeURIComponent(sandboxId);',
      'const url = apiUrl + "/v1/sandboxes/" + sandboxId;',
      "const url = `${apiUrl}/v1/sandboxes/${sandboxId}/exec`;",
    ])
      expect(unguarded("new.ts", line), line).toEqual([`new.ts: ${line}`]);
    expect(
      unguarded("new.ts", 'const url = `${apiUrl}/v1/sandboxes/${pathSegment("omega", id)}`;'),
    ).toEqual([]);
    expect(
      unguarded("new.ts", "const url = `${apiUrl}/files?path=${encodeURIComponent(path)}`;"),
    ).toEqual([]);
  });
});
