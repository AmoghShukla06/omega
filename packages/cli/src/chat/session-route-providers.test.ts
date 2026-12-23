/**
 * The saved route and its notice through real added providers: two OpenAI-compatible servers that serve the same
 * model id, resolved from `models.json` the way a launch resolves them. No provider object is injected.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTranscripts,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
/** The body of every chat request each server got, by provider id. */
const received: Record<string, string[]> = {};
const servers: Server[] = [];
async function chatServer(id: string): Promise<string> {
  received[id] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST") return void response.end('{"object":"list","data":[]}');
      received[id]!.push(body);
      const message = { role: "assistant", content: `reply from ${id}` };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if ((JSON.parse(body) as { stream?: boolean }).stream !== true) {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }], usage }),
        );
        return;
      }
      response.setHeader("content-type", "text/event-stream");
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message }] })}\n\n`);
      const last = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage };
      response.end(`data: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}
let workspace: string;
beforeEach(async () => {
  workspace = sessionWorkspace();
  const home = process.env.OMEGA_HOME!;
  mkdirSync(home, { recursive: true });
  const provider = async (id: string, env: string) => ({
    baseUrl: await chatServer(id),
    auth: { env },
    defaultModel: "m-one",
  });
  writeFileSync(
    path.join(home, "models.json"),
    JSON.stringify({
      version: 1,
      providers: { fxa: await provider("fxa", "FXA_KEY"), fxb: await provider("fxb", "FXB_KEY") },
      models: ["fxa", "fxb"].map((id) => ({ id: "m-one", provider: id })),
    }),
  );
  vi.stubEnv("FXA_KEY", "a");
  vi.stubEnv("FXB_KEY", "b");
});
afterEach(async () => {
  await cleanSessionSaveFixtures();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});
const on = (provider: string, session = "s1"): string[] => [
  "--backend",
  provider,
  "--model",
  "m-one",
  "--session",
  session,
];
const line = async (lines: string[], args: string[]): Promise<string> =>
  (await runLineChat(workspace, undefined, lines, args)).out;
const savedRoute = (): unknown => savedTranscripts(workspace)[0]!.metadata.chatRoute;
const LAST_RAN = "This session last ran on";
describe("a session of an added provider", () => {
  it("line mode, one-shot and --json say that another provider serving the same model id gets the history", async () => {
    expect(await line(["private question", "/exit"], on("fxa"))).toContain("reply from fxa");
    expect(savedRoute()).toEqual({ provider: "fxa", model: "m-one" });
    const json = await line(["/exit"], [...on("fxb"), "--json"]);
    expect(json).toContain('"previousRoute":{"provider":"fxa","model":"m-one"}');
    expect(await line(["/exit"], on("fxb"))).toContain(
      `${LAST_RAN} fxa/m-one. Your next message sends its history to fxb/m-one.`,
    );
    expect(received.fxb).toHaveLength(0);
    const oneShot = await line([], ["next one", ...on("fxb")]);
    expect(oneShot).toContain(
      `${LAST_RAN} fxa/m-one. This message sends its history to fxb/m-one.`,
    );
    expect(oneShot).toContain("reply from fxb");
    expect(savedRoute()).toEqual({ provider: "fxb", model: "m-one" });
  });
  it("moving between line mode and the full-screen chat on one provider says nothing", async () => {
    await line(["first question", "/exit"], on("fxa"));
    const window = await openWindow(workspace, undefined, on("fxa"));
    expect(printed(window.seen)).toContain("resumed s1");
    expect(printed(window.seen)).not.toContain(LAST_RAN);
    await window.ask("second question");
    await window.controller.shutdown?.();
    expect(savedRoute()).toEqual({ provider: "fxa", model: "m-one" });
    const back = await line(["/resume s1", "/exit"], on("fxa"));
    expect(back).toContain("2 turns restored");
    expect(back).not.toContain(LAST_RAN);
  });
});
describe("choosing a provider for the next launch in line mode", () => {
  /** The provider and model each request went to, as the servers saw them. */
  const requested = (): string[] =>
    Object.entries(received).flatMap(([id, bodies]) =>
      bodies.map((body) => `${id}/${(JSON.parse(body) as { model: string }).model}`),
    );
  const savedChoice = (): unknown =>
    JSON.parse(readFileSync(path.join(workspace, ".omega", "chat.config.json"), "utf8"));

  it.each([
    ["another provider", "fxb", "o-one"],
    ["another model of the same provider", "fxa", "m-two"],
  ])(
    "%s: the running chat and its saved route stay where the requests go",
    async (_name, provider, model) => {
      const out = await line([`/getstarted use ${provider} ${model}`, "hey", "/exit"], on("fxa"));
      expect(savedChoice()).toMatchObject({ backend: provider, model });
      expect(new Set(requested())).toEqual(new Set(["fxa/m-one"]));
      expect(savedRoute()).toEqual({ provider: "fxa", model: "m-one" });
      expect(out).toContain("This chat stays on m-one");
      expect(out).toContain("status: turn=1 | status=ready | model=m-one |");
      expect(await line(["/exit"], on("fxa"))).not.toContain(LAST_RAN);
    },
  );
  it("a refused /model leaves the saved route alone too", async () => {
    await line(["/model m-two", "hey", "/exit"], on("fxa"));
    expect(new Set(requested())).toEqual(new Set(["fxa/m-one"]));
    expect(savedRoute()).toEqual({ provider: "fxa", model: "m-one" });
  });
});
describe("the way back in the notice", () => {
  it("line mode gives a command that sends the history to the saved provider only", async () => {
    await line(["private question", "/exit"], on("fxa"));
    const notice = await line(["/exit"], on("fxb"));
    expect(notice).not.toContain("/model fxa");
    const command = /then run: omega chat (.+)$/mu.exec(notice)![1]!;
    expect(command).toBe("--session s1 --backend fxa --model m-one");
    const back = await line(["private follow up", "/exit"], command.split(" "));
    expect(back).not.toContain(LAST_RAN);
    expect(received.fxb).toHaveLength(0);
    expect(received.fxa!.at(-1)).toContain("private question");
    expect(received.fxa!.at(-1)).toContain("private follow up");
    // `/resume` in another line-mode chat gives the same command.
    const resumed = await line(["/resume s1", "/exit"], on("fxb", "s2"));
    expect(resumed).toContain(`then run: omega chat ${command}`);
  });
  it("the full-screen chat goes back with /model", async () => {
    await line(["private question", "/exit"], on("fxa"));
    const window = await openWindow(workspace, undefined, on("fxb"));
    expect(printed(window.seen)).toContain("To go back first: /model fxa/m-one");
    expect(await window.controller.switchModel!("fxa", "m-one")).toMatchObject({ ok: true });
    await window.ask("private follow up");
    expect(received.fxb).toHaveLength(0);
    expect(received.fxa!.at(-1)).toContain("private question");
    expect(savedRoute()).toEqual({ provider: "fxa", model: "m-one" });
  });
});
