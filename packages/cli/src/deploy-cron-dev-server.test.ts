// a cron made on a local omega dev server (as Studio makes one) is paused, resumed and deleted with the
// documented `omega deploy cron <verb> --url <served url> --token-file <path>` form. Real Studio routes with omega dev's
// cron routes (serveDevRoutes) mounted before them, as dev-start.ts mounts them, over an in-memory dev store.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveDevRoutes, type ServeDevRoutes } from "@omega/agent-server";
import { startStudioServer, StudioDevStore, type StudioProject } from "@omega/studio";
import { cronsCommand } from "./crons-command.js";
import { deployCommand } from "./deploy-command.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function devServer() {
  const dir = await mkdtemp(join(tmpdir(), "omega-cron-dev-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const token = randomBytes(32).toString("base64url");
  const store = await StudioDevStore.open({ location: ":memory:" });
  const project = { name: "cron-dev", root: dir, source: "manifest", secretValues: [], entries: [] } as unknown as StudioProject;
  // The cron routes only need the entry a cron names; no firing is due within the test (the schedule is yearly).
  const cronProject = { ...project, entries: [{ id: "greet", kind: "agent" }] } as unknown as StudioProject;
  let routes: ServeDevRoutes | undefined;
  const server = await startStudioServer({ token, devStore: store, project,
    beforeRoutes: (req, res, pathname, redact) => routes?.handle(req, res, pathname, redact) ?? false });
  routes = serveDevRoutes({ devStore: store, project: () => cronProject, studio: { host: "127.0.0.1", port: server.port, token } });
  cleanups.push(async () => { await routes?.stop(); await server.close(); store.close(); });
  const tokenFile = join(dir, "studio.key");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const target = ["--url", server.url, "--token-file", tokenFile];
  const cron = async (...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await deployCommand(["cron", ...args, ...target], { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {} });
    return { code, out, err };
  };
  const listed = async () => {
    let text = "";
    const code = await cronsCommand(["list", "--json", "--server", server.url, "--token-file", tokenFile], { stdout: (chunk) => { text += chunk; }, stderr: () => {} });
    expect(code).toBe(0);
    return (JSON.parse(text) as { crons: Array<{ id: string; paused?: boolean; nextRunAt?: string | null }> }).crons;
  };
  return { token, cron, listed };
}

describe("omega deploy cron --url against a local omega dev server", () => {
  it("creates, pauses, resumes and deletes a cron, and omega crons list sees each change", async () => {
    const s = await devServer();
    const created = await s.cron("create", "--schedule", "0 0 1 1 *", "--entry", "greet", "--input", "{\"name\": \"Ada\"}", "--json");
    expect(created.err).toEqual([]);
    expect(created.code).toBe(0);
    const id = (JSON.parse(created.out.join("\n")) as { id: string }).id;
    expect(id).toMatch(/\S/);
    expect(await s.listed()).toMatchObject([{ id, paused: false }]);

    const paused = await s.cron("pause", id);
    expect(paused).toMatchObject({ code: 0, err: [] });
    expect(paused.out.join("\n")).toContain(`Paused cron ${id}`);
    expect(await s.listed()).toMatchObject([{ id, paused: true, nextRunAt: null }]);

    const resumed = await s.cron("resume", id);
    expect(resumed).toMatchObject({ code: 0, err: [] });
    expect(resumed.out.join("\n")).toContain(`Resumed cron ${id}`);
    const [again] = await s.listed();
    expect(again).toMatchObject({ id, paused: false });
    expect(typeof again?.nextRunAt).toBe("string");

    const refused = await s.cron("delete", id);
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n")).toContain("add --yes to confirm");
    expect(await s.listed()).toHaveLength(1);

    const deleted = await s.cron("delete", id, "--yes");
    expect(deleted).toMatchObject({ code: 0, err: [] });
    expect(deleted.out.join("\n")).toContain(`Deleted cron ${id}`);
    expect(await s.listed()).toEqual([]);
    for (const result of [created, paused, resumed, deleted]) expect([...result.out, ...result.err].join("\n")).not.toContain(s.token);
  });
});
