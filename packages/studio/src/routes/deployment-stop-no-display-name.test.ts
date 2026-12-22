// Privacy contract (the front's verified user never reaches a store): a stop made
// in Studio by a signed-in user keeps only the principal id the front set as x-omega-actor ("user:<id>"). The display name the front
// verified in x-omega-auth-user is never stored: not in the stop answer, not in the stop state Studio reads back, not in any file under
// the store. Status names the stopper from the id at read time ("by dana (signed in, via Studio or the API)", cli
// deploy-local-stop-actor-name.test.ts). Real Studio server over HTTP; the front's headers are set by hand, as info-caller.test.ts does.
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withStudioToken } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { encodeServeAuthUser } from "../receipts/auth-user.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const NAME = "Dana Scully-7f3c";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function everyFile(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await everyFile(full)); else if (entry.isFile()) out.push(full);
  }
  return out;
}

it("STOP-NO-DISPLAY-NAME: a signed-in user's stop keeps the principal id only; the verified display name is in no answer, read or file", async () => {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "stop-no-name-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const server = await startStudioServer({ devStore: store, identity: { mode: "serve" as const, deployment: null, authHandlers: true },
    project: { root: dir, name: "stopper", source: "manifest", entries: [], secretValues: [] } });
  cleanups.push(() => server.close());
  const encoded = encodeServeAuthUser({ identity: "dana", permissions: [], display: { name: NAME } });
  if (!("value" in encoded)) throw new Error("test user refused");
  const headers = new Headers({ "x-omega-actor": "user:dana", "x-omega-auth-user": encoded.value, "content-type": "application/json" });
  const response = await fetch(server.url + "/studio/v1/deployment/stop", withStudioToken(server.token, { method: "POST", headers, body: JSON.stringify({ reason: "incident 42", cancelInFlight: true }) }));
  expect(response.status).toBe(200);
  const answer = await response.text();
  expect(JSON.parse(answer).stopped).toMatchObject({ by: "user:dana", cancelInFlight: true });
  expect(answer).not.toContain(NAME);
  const read = await (await fetch(server.url + "/studio/v1/deployment/stop", withStudioToken(server.token))).text();
  expect(read).not.toContain(NAME);
  expect(Object.keys(JSON.parse(read).stopped).sort()).toEqual(["at", "by", "cancelInFlight", "reason"]);
  await server.close();
  for (const file of await everyFile(dir)) expect((await readFile(file)).includes(Buffer.from(NAME)), file).toBe(false);
});
