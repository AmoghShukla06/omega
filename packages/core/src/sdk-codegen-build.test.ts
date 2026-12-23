import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles, type JsonObject } from "./index.js";

/**
 * The generated clients compile: the TypeScript package passes its own `tsc` build, and, when the
 * toolchains are on PATH, the Python package byte-compiles and the Go module vets. Keyless and
 * offline: the compilers come from this workspace and the host, nothing is installed.
 */
const require = createRequire(import.meta.url);
const TSC = require.resolve("typescript/bin/tsc");
const WORKSPACE_TYPES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../node_modules/@types");

const GET_ONLY: JsonObject = {
  openapi: "3.1.0",
  info: { title: "Tickets", version: "1.0.0" },
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
  security: [{ bearer: [] }],
  paths: {
    "/health": { get: { operationId: "health", security: [], responses: { "200": { description: "up" } } } },
    "/tickets/{ticketId}": {
      get: {
        operationId: "getTicket",
        parameters: [{ name: "ticketId", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": { description: "the ticket" } }
      }
    }
  }
};

const WITH_BODY: JsonObject = {
  ...GET_ONLY,
  paths: {
    ...(GET_ONLY.paths as JsonObject),
    "/tickets": {
      post: {
        operationId: "createTicket",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", properties: { title: { type: "string" } } } } }
        },
        responses: { "201": { description: "created" } }
      }
    }
  }
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeGenerated(openApiDocument: JsonObject, languages: ("typescript" | "python" | "go")[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-sdk-build-"));
  dirs.push(root);
  const plan = createOmegaSdkCodegenPlan({ languages, openApiDocument });
  for (const file of renderOmegaSdkCodegenFiles(plan)) {
    await mkdir(path.dirname(path.join(root, file.path)), { recursive: true });
    await writeFile(path.join(root, file.path), file.content);
  }
  return root;
}

function onPath(command: string): boolean {
  return spawnSync(command, ["--version"], { encoding: "utf8" }).status === 0
    || spawnSync(command, ["version"], { encoding: "utf8" }).status === 0;
}

describe("generated SDK clients build", () => {
  it.each([
    ["an API with no request bodies", GET_ONLY],
    ["an API with a JSON request body", WITH_BODY]
  ])("the TypeScript package passes its own tsc build for %s", async (_label, openApiDocument) => {
    const root = await writeGenerated(openApiDocument, ["typescript"]);
    const pkgDir = path.join(root, "typescript");
    const pkg = JSON.parse(await readFile(path.join(pkgDir, "package.json"), "utf8")) as { devDependencies?: Record<string, string> };
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual(["@types/node", "typescript"]);

    // Stand in for `npm install`: the declared @types/node, from this workspace.
    await mkdir(path.join(pkgDir, "node_modules"), { recursive: true });
    await symlink(WORKSPACE_TYPES, path.join(pkgDir, "node_modules", "@types"), "dir");
    const build = spawnSync(process.execPath, [TSC, "-p", "tsconfig.json"], { cwd: pkgDir, encoding: "utf8" });
    expect(build.stdout + build.stderr).toBe("");
    expect(build.status).toBe(0);
  }, 60_000);

  it.skipIf(!onPath("python3"))("the Python package byte-compiles", async () => {
    const root = await writeGenerated(WITH_BODY, ["python"]);
    const compile = spawnSync("python3", ["-B", "-m", "compileall", "-q", path.join(root, "python")], {
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }
    });
    expect(compile.stdout + compile.stderr).toBe("");
    expect(compile.status).toBe(0);
  }, 60_000);

  it.skipIf(!onPath("python3"))("the Python client keeps its key on the host it was given", async () => {
    const root = await writeGenerated(GET_ONLY, ["python"]);
    const securitySchemes = { inQuery: { type: "apiKey", in: "query", name: "code" }, inHeader: { type: "apiKey", in: "header", name: "page" } };
    const rootWithKey = await writeGenerated({ ...GET_ONLY, components: { securitySchemes } }, ["python"]);
    let location = "";
    const home: string[] = [];
    const other: string[] = [];
    const answering = (seen: string[]) => createServer((request, response) => {
      seen.push(`${request.url} ${request.headers.authorization}`);
      if (request.url!.startsWith("/tickets/1")) response.writeHead(302, { location }).end();
      else response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const servers = [answering(home), answering(other)];
    try {
      await new Promise<void>((done) => servers[0]!.listen(0, "127.0.0.1", done));
      await new Promise<void>((done) => servers[1]!.listen(0, "localhost", done));
      const url = `http://127.0.0.1:${(servers[0]!.address() as AddressInfo).port}`;
      const elsewhere = `http://localhost:${(servers[1]!.address() as AddressInfo).port}`;
      const files = renderOmegaSdkCodegenFiles(createOmegaSdkCodegenPlan({ languages: ["python"], openApiDocument: GET_ONLY }));
      const client = files.find((file) => file.content.includes("class OmegaGeneratedClient"))!;
      const script = [
        "import importlib.util, sys",
        "spec = importlib.util.spec_from_file_location('generated_client', sys.argv[1])",
        "module = importlib.util.module_from_spec(spec); sys.modules['generated_client'] = module; spec.loader.exec_module(module)",
        "try: print(module.OmegaGeneratedClient(sys.argv[2], api_key='stub-credential').request('getTicket', path={'ticketId': '1'}, query=dict([sys.argv[3].split('=')]) if sys.argv[3] else None).status)",
        "except RuntimeError as error: print(error)"
      ].join("\n");
      const call = async (query = "", from = root) => (await promisify(execFile)("python3", ["-B", "-c", script, path.join(from, client.path), url, query], { timeout: 30_000 })).stdout.trim();
      location = "/moved";
      expect(await call()).toBe("200");
      expect(home).toEqual(["/tickets/1 Bearer stub-credential", "/moved Bearer stub-credential"]);
      // A file on another host comes back, and the key stays behind; an address that repeats the query is refused.
      location = `${elsewhere}/file?signature=for-this-file`;
      expect(await call()).toBe("200");
      expect(other).toEqual(["/file?signature=for-this-file undefined"]);
      other.length = 0;
      location = `${elsewhere}/moved?token=secret-part`;
      const refused = `${url} redirected the request to ${elsewhere}, so it was not followed: a key or a body is only sent to the host it was set for. If the server has moved there, set that base_url.`;
      expect(await call("api_key=secret-part")).toBe(refused);
      // The API description says that `code` carries the key. An ordinary parameter may be repeated.
      expect(await call("code=secret-part", rootWithKey)).toBe(refused);
      location = `${elsewhere}/k-1/moved`;
      expect(await call("code=k-1", rootWithKey)).toBe(refused);
      expect(other).toEqual([]);
      expect(await call("page=k-1", rootWithKey)).toBe("200");
      expect(other).toEqual(["/k-1/moved undefined"]);
    } finally {
      for (const server of servers) { server.closeAllConnections(); server.close(); }
    }
  }, 60_000);

  it.skipIf(!onPath("go"))("the Go module vets", async () => {
    const root = await writeGenerated(WITH_BODY, ["go"]);
    const goDir = path.join(root, "go");
    const cache = path.join(root, ".gocache");
    const vet = spawnSync("go", ["vet", "./..."], {
      cwd: goDir,
      encoding: "utf8",
      env: { ...process.env, GOFLAGS: "-mod=mod", GOPROXY: "off", GOCACHE: cache, GOTOOLCHAIN: "local" }
    });
    expect(vet.stdout + vet.stderr).toBe("");
    expect(vet.status).toBe(0);
  }, 120_000);
});
