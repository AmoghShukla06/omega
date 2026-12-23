/**
 * Story: `/remember I prefer ISO-8601` stores a fact; bare `/remember` lists.
 *
 * Command-audit covers the resolver in isolation. This story also drives ChatApp
 * through the public remember/recall hooks (no surface edits).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "../App.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { resolveTuiSlash, routeChatSubmit, type TuiSubmitHandlers } from "../slash.js";
import { createMockTuiController } from "../mock-controller.js";
import { MemoryFileHeldError } from "../../../memory-file-problem.js";
import { STORY_STATUS, submitSlashLine } from "./story-helpers.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

function spyHandlers(): TuiSubmitHandlers & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {};
  const mk = (k: string) => (...a: unknown[]) => {
    calls[k] = a;
  };
  return {
    calls,
    help: mk("help"),
    modelPicker: mk("modelPicker") as (q?: string) => void,
    onboarding: mk("onboarding"),
    clear: mk("clear"),
    exit: mk("exit"),
    interrupt: mk("interrupt"),
    verbosity: mk("verbosity") as (m: "toggle" | "compact" | "verbose") => void,
    sessions: mk("sessions"),
    continueTurn: mk("continueTurn"),
    theme: mk("theme") as (n?: string) => void,
    skin: mk("skin") as (n?: string) => void,
    indicator: mk("indicator") as (n?: string) => void,
    keys: mk("keys"),
    workflowMode: mk("workflowMode") as (m?: "auto" | "direct" | "organism" | "society" | "elastic") => void,
    societyMode: mk("societyMode") as (m: "toggle" | "on" | "off" | "auto" | "elastic") => void,
    talk: mk("talk") as (t?: string) => void,
    processes: mk("processes"),
    memory: mk("memory"),
    memorySearch: mk("memorySearch") as (q?: string) => void,
    remember: mk("remember") as (f: string) => void,
    forget: mk("forget") as (q?: string) => void,
    correction: mk("correction") as (c: "/correct" | "/learn", p?: string) => void,
    skills: mk("skills"),
    societyConfig: mk("societyConfig") as (v?: "depth" | "agents", n?: number) => void,
    overview: mk("overview"),
    mode: mk("mode") as (t?: string) => void,
    browserMode: mk("browserMode") as (t?: "auto" | "approve" | "status" | "toggle") => void,
    login: mk("login"),
    mcpAdd: mk("mcpAdd") as (a: readonly string[]) => void,
    mcpReconnect: mk("mcpReconnect") as (t: string | undefined) => void,
    mcpKey: mk("mcpKey") as (e: string) => void,
    schedule: mk("schedule") as (a: readonly string[]) => void,
    importConfig: mk("importConfig") as (t?: string) => void,
    diff: mk("diff") as (a: readonly string[]) => void,
    undo: mk("undo"),
    redo: mk("redo"),
    backendSlash: mk("backendSlash") as (c: string) => void,
    task: mk("task") as (t: string) => void
  };
}

describe("story: /remember fact vs bare list (resolver)", () => {
  it("whitespace-only /remember lists memory instead of storing an empty fact", () => {
    expect(resolveTuiSlash("/remember")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/remember   ")).toEqual({ kind: "memory" });
    expect(resolveTuiSlash("/remember\t")).toEqual({ kind: "memory" });
  });

  it("/remember <fact> keeps the full fact, including extra spaces inside it", () => {
    expect(resolveTuiSlash("/remember I prefer ISO-8601 dates")).toEqual({
      kind: "remember",
      fact: "I prefer ISO-8601 dates"
    });
    expect(resolveTuiSlash("/remember   I prefer   ISO-8601 dates")).toEqual({
      kind: "remember",
      fact: "I prefer ISO-8601 dates"
    });
  });

  it("routeChatSubmit never sends a bare /remember to the remember handler", () => {
    const h = spyHandlers();
    expect(routeChatSubmit("/remember", h)).toBe("memory");
    expect(h.calls.remember).toBeUndefined();
    expect(h.calls.memory).toEqual([]);
    expect(routeChatSubmit("/remember my name is Tomasz", h)).toBe("remember");
    expect(h.calls.remember).toEqual(["my name is Tomasz"]);
  });
});

describe("story: /remember fact vs bare list (ChatApp)", () => {
  it("with public memory hooks, /remember stores and bare /remember lists", async () => {
    const facts: string[] = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      async rememberUserFact(fact: string) {
        const trimmed = fact.trim();
        if (trimmed.length === 0) return { ok: false as const, content: fact };
        facts.push(trimmed);
        return { ok: true as const, content: trimmed };
      },
      async recallUserFacts() {
        return [...facts];
      }
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    await submitSlashLine(stdin, lastFrame, "/remember I prefer ISO-8601 dates");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("remembered:"));
    expect(lastFrame() ?? "").toContain("I prefer ISO-8601 dates");
    expect(facts).toEqual(["I prefer ISO-8601 dates"]);

    await submitSlashLine(stdin, lastFrame, "/remember");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("saved facts (1)"));
    expect(lastFrame() ?? "").toContain("I prefer ISO-8601 dates");
  });

  it("/memory shows conventions from inspectProjectMemory so they do not look vanished", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      async inspectProjectMemory() {
        return "◇ project memory (2)\nsaved facts (1):\n  • I prefer ISO dates\nalso in this project (1):\n  • convention — always use pnpm\n/memory search <q>";
      },
      async searchProjectMemory(query: string) {
        return query.includes("pnpm")
          ? "◇ 1 match for \"pnpm\":\n  • convention — always use pnpm"
          : `◇ no memory matched "${query}". /memory lists everything in this project.`;
      }
    };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitSlashLine(stdin, lastFrame, "/memory");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("always use pnpm"));
    expect(lastFrame() ?? "").toContain("I prefer ISO dates");
    expect(lastFrame() ?? "").not.toMatch(/Nothing saved yet/i);
    await submitSlashLine(stdin, lastFrame, "/recall pnpm");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 match"));
  });

  it("while the memory file is held, /remember and /forget say why and do not ask to try again", async () => {
    const held = new MemoryFileHeldError("trusted");
    const controller = {
      ...createMockTuiController({ schedule: (fn) => { fn(); } }),
      rememberUserFact: async (fact: string) => ({ ok: false as const, content: fact, reason: held.message }),
      previewForgetUserFact: () => Promise.reject(held),
      forgetUserFact: () => Promise.reject(held)
    };
    const { frames, lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    const answers = () => frames.join("").split("held until the folder is trusted").length - 1;
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    for (const line of ["/remember I prefer ISO-8601 dates", "/forget dates", "/forget dates --yes"]) {
      const before = answers();
      await submitSlashLine(stdin, lastFrame, line);
      await vi.waitFor(() => expect(answers(), line).toBeGreaterThan(before));
    }
    expect(frames.join("")).not.toMatch(/please try again|could not read memory/u);
  });
  it("without memory hooks, both forms say memory isn't available — they do not silent-drop", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STORY_STATUS} columns={110} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    await submitSlashLine(stdin, lastFrame, "/remember I prefer ISO-8601 dates");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("memory isn't available"));
    expect(lastFrame() ?? "").not.toContain("(no output)");

    await submitSlashLine(stdin, lastFrame, "/remember");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("memory isn't available"));
  });
});
