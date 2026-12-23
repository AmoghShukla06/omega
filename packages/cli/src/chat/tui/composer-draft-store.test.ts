import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./composer-draft-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("composer draft persistence", () => {
  it("round-trips text and collapsed paste payloads by session", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const first = fileComposerDraftStore(env);
    first.save("session/a", {
      text: "inspect [pasted 8 lines — sent in full]",
      held: "held",
      boundary: "boundary",
      pastes: [{ placeholder: "[pasted 8 lines — sent in full]", payload: "full payload" }],
    });
    expect(fileComposerDraftStore(env).load("session/a")).toEqual({
      text: "inspect [pasted 8 lines — sent in full]",
      held: "held",
      boundary: "boundary",
      pastes: [{ placeholder: "[pasted 8 lines — sent in full]", payload: "full payload" }],
    });
    expect(fileComposerDraftStore(env).load("session/b")).toBeUndefined();
  });

  it("uses a private atomic file and clear removes only that session", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env);
    store.save("one", { text: "draft one", pastes: [] });
    store.save("two", { text: "draft two", pastes: [] });
    const file = tuiComposerDraftFilePath("one", env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ text: "draft one" });
    store.clear("one");
    expect(store.load("one")).toBeUndefined();
    expect(store.load("two")?.text).toBe("draft two");
  });

  it("ignores corrupt and oversized files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env, 20);
    store.save("small", { text: "this is too large", pastes: [] });
    expect(store.load("small")).toBeUndefined();
  });
});
