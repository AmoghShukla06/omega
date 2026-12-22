import { afterEach, describe, expect, it } from "vitest";
import { sessionRouteChangeNote, trackSessionRoute } from "./session-route.js";
import { resumeHint } from "./session-saves.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  savedTranscripts,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const LAST_RAN = "This session last ran on first-provider/";

describe("a session reopened on another provider", () => {
  const seeded = async (): Promise<string> => {
    const workspace = sessionWorkspace();
    await runLineChat(
      workspace,
      new ScriptedModel(() => "ok", "first-provider"),
      ["seed", "/exit"],
      ["--session", "s1"],
    );
    return workspace;
  };

  it("the full-screen chat says so before the first message goes there, and once", async () => {
    const workspace = await seeded();
    const second = new ScriptedModel(() => "ok", "second-provider");
    const window = await openWindow(workspace, second, ["--session", "s1"]);
    expect(printed(window.seen)).toContain(LAST_RAN);
    expect(printed(window.seen)).toContain(
      "Your next message sends its history to second-provider/",
    );
    expect(second.requests).toHaveLength(0);
    await window.ask("next");
    await window.controller.shutdown?.();
    const again = await openWindow(workspace, new ScriptedModel(() => "ok", "second-provider"), [
      "--session",
      "s1",
    ]);
    expect(printed(again.seen)).not.toContain("This session last ran on");
  });

  it("line mode, /resume and --json say so too", async () => {
    const workspace = await seeded();
    const second = () => new ScriptedModel(() => "ok", "second-provider");
    expect((await runLineChat(workspace, second(), ["/exit"], ["--session", "s1"])).out).toContain(
      LAST_RAN,
    );
    expect((await runLineChat(workspace, second(), ["/resume s1", "/exit"])).out).toContain(
      LAST_RAN,
    );
    const json = await runLineChat(workspace, second(), ["/exit"], ["--session", "s1", "--json"]);
    expect(json.out).toContain('"previousRoute":{"provider":"first-provider"');
  });

  it("the same provider and model say nothing", async () => {
    const workspace = await seeded();
    const { out } = await runLineChat(
      workspace,
      new ScriptedModel(() => "ok", "first-provider"),
      ["/exit"],
      ["--session", "s1"],
    );
    expect(out).toContain("1 turn restored");
    expect(out).not.toContain("This session last ran on");
  });

  it("names what to do when no model is connected, and drops ids that are not plain", async () => {
    expect(
      sessionRouteChangeNote({ provider: "px", model: "m1" }, { provider: "echo", model: "echo" }),
    ).toMatch(/last ran on px\/m1, and this chat has no model connected\. .*omega providers add/u);
    expect(
      sessionRouteChangeNote({ provider: "echo", model: "echo" }, { provider: "px", model: "m1" }),
    ).toBeUndefined();
    const workspace = await seeded();
    expect(savedTranscripts(workspace)[0]!.metadata.chatRoute).toMatchObject({
      provider: "first-provider",
    });
  });
});

describe("the route a chat records", () => {
  const started = (runtime: object, model: string) =>
    trackSessionRoute({ provider: { id: model }, model, ...runtime } as never, () => ({
      provider: "live",
      model,
    }))();
  it("is the backend and model a launch flag can name", () => {
    const openai = { provider: "openai", model: "gpt-5-mini" };
    // `--model openai/gpt-5-mini`, alone and beside `--backend openai`: one route, so no false notice between them.
    const route = { provider: { id: "openai:gpt-5-mini", route: { providerId: "openai" } } };
    expect(started(route, "openai/gpt-5-mini")).toEqual(openai);
    const named = { requestedBackend: "openai", chatVendor: "openai" };
    expect(started(named, "openai/gpt-5-mini")).toEqual(openai);
    expect(started(named, "gpt-5-mini")).toEqual(openai);
    // An id that starts with the name of the proxy or added provider serving it is kept whole.
    const proxy = { requestedBackend: "openrouter", chatVendor: "openrouter" };
    expect(started(proxy, "openrouter/auto").model).toBe("openrouter/auto");
    expect(started({ requestedBackend: "fxa" }, "fxa/m1").model).toBe("fxa/m1");
  });
  it("follows a switch of provider or model", () => {
    let live = { provider: "openai", model: "m1" };
    const route = trackSessionRoute(
      { requestedBackend: "openai", provider: { id: "openai:m1" }, model: "m1" } as never,
      () => live,
    );
    expect(route()).toEqual({ provider: "openai", model: "m1" });
    live = { provider: "anthropic", model: "m2" };
    expect(route()).toEqual(live);
  });
});
describe("the resume command on exit", () => {
  const input = { launchModel: "m1", model: "m1", sessionId: "s1", recordId: "r1" };

  it("names the backend and model the launch named", () => {
    expect(resumeHint({ ...input, launchArgs: ["--backend", "px", "--model", "m1"] })).toBe(
      "resume: omega chat --continue --backend px --model m1 (or --session s1 --backend px --model m1)",
    );
  });

  it("stays short when the launch named none, or /model changed it (saved for the project)", () => {
    expect(resumeHint({ ...input, launchArgs: [] })).toBe(
      "resume: omega chat --continue (or --session s1)",
    );
    expect(
      resumeHint({ ...input, launchArgs: ["--backend", "px", "--model", "m1"], model: "m2" }),
    ).toBe("resume: omega chat --continue (or --session s1)");
  });
});
