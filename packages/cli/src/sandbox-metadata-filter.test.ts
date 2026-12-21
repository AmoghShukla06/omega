// `omega sandbox list --metadata key=value` (repeatable, all must match) filters by label, and `create --metadata`
// labels an Omega sandbox. The server filters Omega lists; the CLI re-checks every row so a server or
// provider that ignores the filter never widens the result.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseMetadataPair, sandboxCommand, type SandboxCommandIo } from "./sandbox-command.js";
import { ownField } from "./own-fields.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

const owner = { "omega.owner": "omega-sandbox-hosted" };
const omegaA = {
  id: "sbx_0123456789abcdef01234567",
  state: "running",
  metadata: { team: "eval", env: "dev" },
};
const omegaB = {
  id: "sbx_89abcdef0123456789abcdef",
  state: "running",
  metadata: { team: "infra", count: 3 },
};
const omegaBare = { id: "sbx_fedcba9876543210fedcba98", state: "running" };

async function fixture(options: { serverFilters: boolean }) {
  const seen: Array<{ method: string; path: string; search: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(ownField(req, "url") ?? "/", "http://127.0.0.1");
      const method = ownField(req, "method") ?? "GET";
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method, path: url.pathname, search: url.search, body });
      const send = (value: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/omega/workspace/sandboxes" && method === "GET") {
        let items = [omegaA, omegaB, omegaBare];
        for (const wanted of options.serverFilters ? url.searchParams.getAll("metadata") : []) {
          const [key, value] = [
            wanted.slice(0, wanted.indexOf("=")),
            wanted.slice(wanted.indexOf("=") + 1),
          ];
          items = items.filter((item) => ownField(ownField(item, "metadata") ?? {}, key) === value);
        }
        send({ sandboxes: items });
        return;
      }
      if (url.pathname === "/omega/workspace/sandboxes" && method === "POST") {
        send({ sandbox: { id: omegaA.id, state: "running" } });
        return;
      }
      if (url.pathname.startsWith("/e2b/v2/sandboxes")) {
        send([
          { sandboxID: "box-1", state: "running", metadata: { ...owner, team: "eval" } },
          { sandboxID: "box-2", state: "running", metadata: { ...owner, team: "infra" } },
        ]);
        return;
      }
      if (url.pathname.startsWith("/daytona/sandbox")) {
        send([
          { id: "box-3", state: "started", labels: { ...owner, team: "eval" } },
          { id: "box-4", state: "started", labels: owner },
        ]);
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = { FUTUREAGI_OMEGA_API_KEY: "omega-key-fixture", OMEGA_BASE_URL: `${base}/omega` };
  const run = async (args: readonly string[], overrides: SandboxCommandIo = {}) => {
    let text = "";
    const code = await sandboxCommand(args, {
      env,
      apiUrls: { omega: `${base}/omega`, e2b: `${base}/e2b`, daytona: `${base}/daytona` },
      ...overrides,
      stdout: (chunk) => {
        text += chunk;
      },
    });
    return { code, text };
  };
  return { run, seen, base, env };
}

describe("omega sandbox --metadata", () => {
  it("sends the label filter to the Omega server and prints only matching sandboxes", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run(["list", "--provider", "omega", "--metadata", "team=eval", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.text).map((row: { id: string }) => row.id)).toEqual([omegaA.id]);
    expect(f.seen[0]).toMatchObject({
      method: "GET",
      path: "/omega/workspace/sandboxes",
      search: `?metadata=${encodeURIComponent("team=eval")}`,
    });
  });

  it("still filters when the server ignores the query", async () => {
    const f = await fixture({ serverFilters: false });
    const r = await f.run(["list", "--provider", "omega", "--metadata", "team=infra"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(omegaB.id);
    expect(r.text).not.toContain(omegaA.id);
    expect(r.text).not.toContain(omegaBare.id);
  });

  it("lists everything without --metadata and sends no query", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run(["list", "--provider", "omega", "--json"]);
    expect(JSON.parse(r.text)).toHaveLength(3);
    expect(f.seen[0]?.search).toBe("");
  });

  it("filters E2B metadata and Daytona labels on the client", async () => {
    const f = await fixture({ serverFilters: true });
    const e2b = await f.run(["list", "--provider", "e2b", "--metadata", "team=eval", "--json"], {
      env: { E2B_API_KEY: "fixture-e2b-key" },
    });
    expect(JSON.parse(e2b.text).map((row: { id: string }) => row.id)).toEqual(["box-1"]);
    const daytona = await f.run(
      ["list", "--provider", "daytona", "--metadata", "team=eval", "--json"],
      { env: { DAYTONA_API_KEY: "fixture-daytona-key" } },
    );
    expect(JSON.parse(daytona.text).map((row: { id: string }) => row.id)).toEqual(["box-3"]);
  });

  it("labels an Omega sandbox on create", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run(["create", "--provider", "omega", "--metadata", "team=eval", "--json"]);
    expect(r.code).toBe(0);
    const post = f.seen.find((req) => req.method === "POST");
    expect(JSON.parse(post?.body ?? "{}")).toMatchObject({ metadata: { team: "eval" } });
  });

  it("rejects create --metadata on providers whose labels Omega does not set", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run(["create", "--provider", "e2b", "--metadata", "team=eval"], {
      env: { E2B_API_KEY: "fixture-e2b-key" },
    });
    expect(r.code).toBe(2);
    expect(f.seen).toEqual([]);
  });

  it.each([["team"], ["=eval"], ["team="], ["-x=1"], ["te am=1"], ["team=a\nb"]])(
    "rejects malformed --metadata %j before any request",
    async (raw) => {
      const f = await fixture({ serverFilters: true });
      const r = await f.run(["list", "--provider", "omega", "--metadata", raw]);
      expect(r.code).toBe(2);
      expect(f.seen).toEqual([]);
    },
  );

  it("repeats --metadata as an AND filter, one query parameter per label", async () => {
    const f = await fixture({ serverFilters: false });
    const both = await f.run([
      "list",
      "--provider",
      "omega",
      "--metadata",
      "team=eval",
      "--metadata",
      "env=dev",
      "--json",
    ]);
    expect(both.code).toBe(0);
    expect(JSON.parse(both.text).map((row: { id: string }) => row.id)).toEqual([omegaA.id]);
    expect(new URLSearchParams(f.seen[0]?.search).getAll("metadata")).toEqual([
      "team=eval",
      "env=dev",
    ]);
    const none = await f.run([
      "list",
      "--provider",
      "omega",
      "--metadata",
      "team=eval",
      "--metadata",
      "env=prod",
      "--json",
    ]);
    expect(JSON.parse(none.text)).toEqual([]);
  });

  it("rejects the same --metadata key twice", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run([
      "list",
      "--provider",
      "omega",
      "--metadata",
      "a=1",
      "--metadata",
      "a=2",
    ]);
    expect(r.code).toBe(2);
    expect(f.seen).toEqual([]);
  });

  it("shows each Omega sandbox's labels in JSON and in a text labels column", async () => {
    const f = await fixture({ serverFilters: true });
    const json = await f.run(["list", "--provider", "omega", "--json"]);
    expect(JSON.parse(json.text)).toEqual([
      {
        id: omegaA.id,
        provider: "omega",
        state: "running",
        metadata: { team: "eval", env: "dev" },
      },
      { id: omegaB.id, provider: "omega", state: "running", metadata: { team: "infra" } },
      { id: omegaBare.id, provider: "omega", state: "running" },
    ]);
    const text = await f.run(["list", "--provider", "omega"]);
    expect(text.text).toBe(
      `${omegaA.id}  omega  running  -  team=eval,env=dev\n${omegaB.id}  omega  running  -  team=infra\n${omegaBare.id}  omega  running  -\n`,
    );
  });

  it("labels an Omega sandbox with several --metadata pairs on create", async () => {
    const f = await fixture({ serverFilters: true });
    const r = await f.run([
      "create",
      "--provider",
      "omega",
      "--metadata",
      "team=eval",
      "--metadata",
      "env=dev",
      "--json",
    ]);
    expect(r.code).toBe(0);
    const post = f.seen.find((req) => req.method === "POST");
    expect(JSON.parse(post?.body ?? "{}").metadata).toEqual({ team: "eval", env: "dev" });
  });

  it("parses keys with dots, colons and slashes and keeps '=' inside the value", () => {
    expect(parseMetadataPair("omega.dev/team:x=a=b")).toEqual({
      key: "omega.dev/team:x",
      value: "a=b",
    });
  });
});
