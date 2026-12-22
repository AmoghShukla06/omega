import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { traceCommand } from "./trace-command.js";

const event = (id: string, traceId: string, seconds: number, kind = "run.started", data: Record<string, unknown> = {}) => ({
  id, traceId, runId: traceId, kind, timestamp: new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString(), data
});
const sample = () => [
  event("old-end", "old", 3, "run.completed"),
  event("child", "alpha", 12, "tool.failed", { parentId: "root", error: "failure" }),
  event("beta-root", "beta", 10),
  event("old-root", "old", 1),
  event("root", "alpha", 10),
  event("grandchild", "alpha", 13, "tool.completed", { parent_id: "child" })
];
async function fixture(run: (file: string, dir: string) => Promise<void>, events = sample()) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-list-"));
  try {
    const file = path.join(dir, "traces.json");
    await writeFile(file, JSON.stringify({ events }));
    await run(file, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function invoke(args: string[]) {
  let text = "";
  const code = await traceCommand(args, { stdout: { write: (chunk) => { text += chunk; } } });
  return { code, text };
}

it("trace help describes positional run IDs and the asked-run backlink", async () => {
  const response = await invoke(["--help"]);
  expect(response.code).toBe(0);
  expect(response.text).toContain("get accepts run_ and workflow_run_ IDs in place of <traceId>");
  expect(response.text).toContain("can include the masked question");
});

describe("local trace list/get/export", () => {
  it("lists newest first, breaks ties by id, and summarizes counts, duration, kinds and errors", async () => {
    await fixture(async (file) => {
      const result = await invoke(["list", "--trace-file", file, "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.text).traces).toEqual([
        { traceId: "alpha", eventCount: 3, firstTimestamp: event("", "", 10).timestamp,
          lastTimestamp: event("", "", 13).timestamp, durationMs: 3000,
          kinds: ["run.started", "tool.failed", "tool.completed"], hasError: true },
        { traceId: "beta", eventCount: 1, firstTimestamp: event("", "", 10).timestamp,
          lastTimestamp: event("", "", 10).timestamp, durationMs: 0, kinds: ["run.started"], hasError: false },
        { traceId: "old", eventCount: 2, firstTimestamp: event("", "", 1).timestamp,
          lastTimestamp: event("", "", 3).timestamp, durationMs: 2000,
          kinds: ["run.started", "run.completed"], hasError: false }
      ]);
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.text.indexOf("alpha")).toBeLessThan(human.text.indexOf("beta"));
      expect(human.text).toContain("3000ms");
      expect(human.text).toContain("error=true");
    });
  });

  it("omits the error field for tool availability transitions without hiding actual errors", async () => {
    await fixture(async (file) => {
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.code).toBe(0);
      const lines = human.text.trimEnd().split("\n");
      expect.soft(lines.find((line) => line.startsWith("withdrawal "))).not.toContain("error=");
      expect.soft(lines.find((line) => line.startsWith("restoration "))).not.toContain("error=");
      expect(lines.find((line) => line.startsWith("failure "))).toContain("error=true");
      expect(lines.find((line) => line.startsWith("ordinary "))).toContain("error=false");

      const json = await invoke(["list", "--trace-file", file, "--json"]);
      expect(json.code).toBe(0);
      const rows = JSON.parse(json.text).traces as { traceId: string; hasError?: boolean }[];
      expect.soft(rows.find((row) => row.traceId === "withdrawal")).not.toHaveProperty("hasError");
      expect.soft(rows.find((row) => row.traceId === "restoration")).not.toHaveProperty("hasError");
      expect(rows.find((row) => row.traceId === "failure")?.hasError).toBe(true);
      expect(rows.find((row) => row.traceId === "ordinary")?.hasError).toBe(false);
    }, [
      event("start", "withdrawal", 0),
      event("withdraw", "withdrawal", 1, "tool.withdrawn", { turn: 1, name: "x", tool: "x", reason: "removed" }),
      event("restore", "restoration", 2, "tool.restored", { turn: 2, name: "x", tool: "x" }),
      event("other-withdraw", "failure", 1, "tool.withdrawn", { turn: 1, tool: "x", reason: "unavailable" }),
      event("fail", "failure", 2, "agent.failed"),
      event("ordinary-start", "ordinary", 0)
    ]);
  });

  it("pages traces rather than individual events", async () => {
    await fixture(async (file) => {
      const page = await invoke(["list", "--trace-file", file, "--offset", "1", "--limit", "1", "--json"]);
      expect(page.code).toBe(0);
      expect(JSON.parse(page.text).traces.map((row: { traceId: string }) => row.traceId)).toEqual(["beta"]);
      const empty = await invoke(["list", "--trace-file", file, "--offset", "99", "--json"]);
      expect(JSON.parse(empty.text).traces).toEqual([]);
    });
  });

  it("gets chronological events, indenting parent ids from data without losing payloads", async () => {
    await fixture(async (file) => {
      const human = await invoke(["get", "alpha", "--trace-file", file]);
      expect(human.code).toBe(0);
      const lines = human.text.trimEnd().split("\n");
      expect(lines[0]).toContain("root");
      expect(lines[0]?.startsWith(" ")).toBe(false);
      expect(lines[1]?.startsWith("  ")).toBe(true);
      expect(lines[1]).toContain("child");
      expect(lines[2]?.startsWith("    ")).toBe(true);
      const json = await invoke(["get", "alpha", "--trace-file", file, "--json"]);
      expect(JSON.parse(json.text).events.map((row: { id: string }) => row.id)).toEqual(["root", "child", "grandchild"]);
      expect(JSON.parse(json.text).events[1].data).toEqual({ parentId: "root", error: "failure" });
    });
  });

  it("keeps nested spans with their parent and prints event rows for other kinds", async () => {
    const span = (id: string, name: string, start: number, end: number, parentSpanId?: string) =>
      event(id, "calls", end, "span.custom", { name, status: "OK", durationMs: (end - start) * 1000,
        startTime: event("", "", start).timestamp, spanId: `span-${id}`, ...(parentSpanId ? { parentSpanId } : {}) });
    const answer = span("root", "answer", 1, 9);
    const fetch = span("child", "fetch", 1, 7, "span-root");
    const generate = span("other", "generate", 2, 3, "span-root");
    const decode = span("leaf", "decode", 4, 4.125, "span-child");
    const tick = event("tick", "calls", 5, "run.completed", { name: "tick", status: "OK", durationMs: 0 });
    const completed = [generate, decode, tick, fetch, answer];
    await fixture(async (file) => {
      const args = ["get", "calls", "--trace-file", file];
      expect(await invoke(args)).toEqual({ code: 0, text: [
        "answer  OK  8000 ms", "  fetch  OK  6000 ms", "    decode  OK  125 ms",
        "  generate  OK  1000 ms", `tick  ${tick.timestamp}  run.completed`, ""
      ].join("\n") });
      expect(await invoke([...args, "--json"])).toEqual({ code: 0,
        text: `${JSON.stringify({ traceId: "calls", events: completed, remaining: 0 }, null, 2)}\n` });
    }, completed);
  });

  it("orders siblings by sub-millisecond starts and falls back to an in-file event parent", async () => {
    const root = event("root", "calls", 1);
    const early = event("early", "calls", 4, "span.custom", { name: "early", status: "OK", durationMs: 1,
      startTime: "2026-01-01T00:00:02.000100Z", spanId: "span-early", parentSpanId: "missing", parentId: "root" });
    const late = event("late", "calls", 3, "span.custom", { name: "late", status: "ERROR", durationMs: 1,
      startTime: "2026-01-01T00:00:02.000900Z", spanId: "span-late", parentId: "root" });
    await fixture(async (file) => {
      expect(await invoke(["get", "calls", "--trace-file", file])).toEqual({ code: 0, text: [
        `root  ${root.timestamp}  run.started`, "  early  OK  1 ms", "  late  ERROR  1 ms", ""
      ].join("\n") });
    }, [root, late, early]);
  });

  it("masks span text before normalizing and removes terminal controls", async () => {
    const parts = [randomBytes(10).toString("hex"), randomBytes(10).toString("hex")];
    const marker = parts.join("\u0007");
    vi.stubEnv("OPENAI_API_KEY", marker);
    try {
      const span = event("span", "calls", 3, "span.custom", { name: marker, status: "OK\u{202e}\n", durationMs: 2,
        spanId: "span-id" });
      await fixture(async (file) => {
        const result = await invoke(["get", "calls", "--trace-file", file]);
        expect(result.code).toBe(0);
        expect(parts.some((part) => result.text.includes(part))).toBe(false);
        expect(result.text).toContain("OK  2 ms\n");
        expect(result.text).not.toMatch(/[\u0007\u202e]/);
      }, [span]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prints flat traces in time order without indentation", async () => {
    await fixture(async (file) => {
      const result = await invoke(["get", "old", "--trace-file", file]);
      expect(result.code).toBe(0);
      const lines = result.text.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => !line.startsWith(" "))).toBe(true);
      expect(lines[0]).toContain("old-root");
      expect(lines[1]).toContain("old-end");
    });
  });

  it("caps get at 500 events with an explicit remaining count, including valid JSON output", async () => {
    await fixture(async (file) => {
      const human = await invoke(["get", "large", "--trace-file", file]);
      expect(human.code).toBe(0);
      expect(human.text.trimEnd().split("\n")).toHaveLength(501);
      expect(human.text).toContain("+2 more\n");
      const json = await invoke(["get", "large", "--trace-file", file, "--json"]);
      expect(JSON.parse(json.text).events).toHaveLength(500);
      expect(JSON.parse(json.text).remaining).toBe(2);
    }, Array.from({ length: 502 }, (_, i) => event(`event-${i}`, "large", i)));
  });

  it("exports JSONL with optional trace filtering and complete event data", async () => {
    await fixture(async (file) => {
      const all = await invoke(["export", "--trace-file", file]);
      expect(all.code).toBe(0);
      expect(all.text.trimEnd().split("\n")).toHaveLength(6);
      const filtered = await invoke(["export", "--trace-file", file, "--trace-id", "alpha", "--format", "jsonl"]);
      expect(filtered.code).toBe(0);
      const rows = filtered.text.trimEnd().split("\n").map((line) => JSON.parse(line));
      expect(rows).toHaveLength(3);
      expect(rows.every((row) => row.traceId === "alpha")).toBe(true);
      expect(rows.find((row) => row.id === "child").data.error).toBe("failure");
    });
  });

  it("creates --out once and never overwrites an existing file", async () => {
    await fixture(async (file, dir) => {
      const destination = path.join(dir, "export.jsonl");
      const args = ["export", "--trace-file", file, "--trace-id", "old", "--out", destination];
      expect((await invoke(args)).code).toBe(0);
      const first = await readFile(destination, "utf8");
      expect(first.trimEnd().split("\n")).toHaveLength(2);
      const again = await invoke(args);
      expect(again.code).toBe(1);
      expect(again.text).toContain("error:");
      expect(await readFile(destination, "utf8")).toBe(first);
    });
  });

  it.each([
    ["list", "--limit", "0"], ["list", "--limit", "-1"], ["list", "--limit", "1.5"],
    ["list", "--limit", "NaN"], ["list", "--limit", "9007199254740992"], ["list", "--limit"],
    ["list", "--offset", "-1"], ["list", "--offset", "1e2"], ["list", "--offset"],
    ["export", "--format", "json"], ["export", "--format"], ["export", "--out"],
    ["export", "--trace-id", ""], ["export", "--trace-id", "bad\nid"], ["export", "--trace-id"],
    ["get"], ["get", " "], ["get", "bad\nid"], ["list", "--unknown", "x"],
    ["list", "--limit", "1", "--limit", "2"]
  ])("validates arguments before opening a nonexistent file: %j", async (...args) => {
    await fixture(async (_file, dir) => {
      const result = await invoke([...args, "--trace-file", path.join(dir, "missing.json")]);
      expect(result.code).toBe(2);
      expect(result.text).toContain("error:");
      expect(result.text).not.toContain("ENOENT");
    });
  });

  it("reports missing files and unknown trace ids with exit 1", async () => {
    await fixture(async (file, dir) => {
      const missing = await invoke(["list", "--trace-file", path.join(dir, "missing.json")]);
      expect(missing.code).toBe(1);
      expect(missing.text).toContain("missing.json");
      for (const args of [["get", "absent"], ["export", "--trace-id", "absent"]]) {
        const result = await invoke([...args, "--trace-file", file]);
        expect(result.code).toBe(1);
        expect(result.text).toContain("No trace absent");
      }
      expect((await invoke(["list"])).code).toBe(2);
    });
  });

  it("reads array and traceEvents envelopes and bounds long display fields", async () => {
    await fixture(async (file) => {
      const id = "trace-" + "x".repeat(1000);
      for (const raw of [[event("root", id, 1)], { traceEvents: [event("root", id, 1)] }]) {
        await writeFile(file, JSON.stringify(raw));
        const result = await invoke(["list", "--trace-file", file]);
        expect(result.code).toBe(0);
        expect(result.text.length).toBeLessThan(500);
        expect((await invoke(["get", id, "--trace-file", file, "--json"])).code).toBe(0);
      }
    });
  });

  it("handles cyclic and orphan parents without dropping events or looping", async () => {
    await fixture(async (file) => {
      const result = await invoke(["get", "cycle", "--trace-file", file]);
      expect(result.code).toBe(0);
      expect(result.text.trimEnd().split("\n")).toHaveLength(3);
    }, [event("a", "cycle", 1, "run.started", { parentId: "b" }),
      event("b", "cycle", 2, "run.started", { parentId: "a" }),
      event("c", "cycle", 3, "run.started", { parentId: "missing" })]);
  });
});

describe("trace list of traced() spans", () => {
  const span = (id: string, status: string, seconds: number) => ({
    id, traceId: "traced", runId: "traced-run", kind: "span.custom",
    timestamp: new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString(),
    data: { name: id, parentSpanId: "span_00000000", status, durationMs: 1 }
  });

  it("reports a trace with an ERROR span as an error and one with only OK spans as clean", async () => {
    await fixture(async (file) => {
      const result = await invoke(["list", "--trace-file", file, "--json"]);
      const rows = JSON.parse(result.text).traces as { traceId: string; hasError: boolean }[];
      expect(rows.map((row) => [row.traceId, row.hasError])).toEqual([["traced", true], ["clean", false]]);
      expect((await invoke(["list", "--trace-file", file])).text).toContain("error=true");
    }, [span("inner-step", "ERROR", 3), span("outer-step", "OK", 4),
      { ...span("clean-step", "OK", 1), traceId: "clean", runId: "clean-run" }]);
  });
});

describe("local trace get of a chat run", () => {
  it("names the tool on a tool step, and whether it finished ok, so a chat's file read is visible", async () => {
    await fixture(async (file) => {
      const result = await invoke(["get", "chat", "--trace-file", file]);
      expect(result.code).toBe(0);
      const lines = result.text.trimEnd().split("\n");
      expect(lines).toHaveLength(5);
      expect(lines[0]).toMatch(/  run\.started$/);
      expect(lines[1]).toMatch(/  tool\.started  file_read$/);
      expect(lines[2]).toMatch(/  tool\.finished  file_read ok$/);
      expect(lines[3]).toMatch(/  tool\.finished  shell failed$/);
      expect(lines[4]).toMatch(/  tool\.started  evilname$/);
    }, [event("evil", "chat", 5, "tool.started", { name: "evil\nname\u001b[2J" }), event("start", "chat", 1), event("read", "chat", 2, "tool.started", { name: "file_read", callId: "c1" }),
      event("read-done", "chat", 3, "tool.finished", { name: "file_read", callId: "c1", ok: true }),
      event("shell-done", "chat", 4, "tool.finished", { name: "shell", callId: "c2", ok: false })]);
  });
});

describe("local trace list and get with no --trace-file", () => {
  const NAMES = ["OMEGA_TRACE_FILE", "OMEGA_TRACES_SERVER", "OMEGA_TRACES_TOKEN_FILE", "OMEGA_PROFILE", "OMEGA_HOME"] as const;
  /** Runs in a fresh folder with no Studio connection and no active profile, then puts the folder and environment back. */
  async function inFolder(run: (dir: string) => Promise<void>) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-default-"));
    const saved = new Map(NAMES.map((name) => [name, Object.hasOwn(process.env, name) ? process.env[name] : undefined]));
    const cwd = process.cwd();
    try {
      for (const name of NAMES) delete process.env[name];
      process.env.OMEGA_HOME = path.join(dir, "home");
      process.chdir(dir);
      await run(dir);
    } finally {
      process.chdir(cwd);
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("reads .omega/trace.json in the current folder when it exists", async () => {
    await inFolder(async (dir) => {
      await mkdir(path.join(dir, ".omega"));
      await writeFile(path.join(dir, ".omega", "trace.json"), JSON.stringify({ events: sample() }));
      const listed = await invoke(["list", "--json"]);
      expect(listed.code, listed.text).toBe(0);
      expect(JSON.parse(listed.text).traces.map((row: { traceId: string }) => row.traceId)).toEqual(["alpha", "beta", "old"]);
      const shown = await invoke(["get", "alpha"]);
      expect(shown.code, shown.text).toBe(0);
      expect(shown.text.trimEnd().split("\n")).toHaveLength(3);
      expect(shown.text).toContain("tool.failed");
      const exported = await invoke(["export", "--trace-id", "beta"]);
      expect(exported.code, exported.text).toBe(0);
      expect(exported.text.trimEnd().split("\n")).toHaveLength(1);
    });
  });

  it("reads OMEGA_TRACE_FILE first when it is set", async () => {
    await inFolder(async (dir) => {
      await mkdir(path.join(dir, ".omega"));
      await writeFile(path.join(dir, ".omega", "trace.json"), JSON.stringify({ events: sample() }));
      await writeFile(path.join(dir, "other.json"), JSON.stringify({ events: [event("only", "gamma", 5)] }));
      process.env.OMEGA_TRACE_FILE = path.join(dir, "other.json");
      const listed = await invoke(["list", "--json"]);
      expect(listed.code, listed.text).toBe(0);
      expect(JSON.parse(listed.text).traces.map((row: { traceId: string }) => row.traceId)).toEqual(["gamma"]);
    });
  });

  it("asks for --trace-file in a folder with no trace file, as before", async () => {
    await inFolder(async () => {
      expect(await invoke(["list"])).toEqual({ code: 2, text: "error: --trace-file needs a <path>\n" });
    });
  });
});

describe("step 7: trace list names each trace's agent, and who asked an asked agent", () => {
  const ran = (id: string, traceId: string, runId: string, seconds: number, kind: string, data: Record<string, unknown>) => ({ ...event(id, traceId, seconds, kind, data), runId });
  const walk = () => [
    ran("w1", "wf", "workflow_run_1", 1, "workflow.started", { workflowId: "chat-turn" }),
    ran("p1", "planner", "run_planner", 2, "run.started", { agentId: "trip-planner", agentName: "Trip Planner" }),
    ran("d1", "asked", "run_desk", 4, "run.started", { agentId: "travel-desk", agentName: "Travel Desk" }),
    ran("d2", "asked", "run_desk", 5, "agent.ask.received", { askId: "ask_1", fromAgentId: "trip-planner", fromRunId: "run_planner", fromTraceId: "planner", toRunId: "run_desk" }),
    ran("x1", "plain", "run_plain", 0, "tool.completed", {})
  ];

  it("step 7: names a run's agent from run.started, a workflow by its id, an asked run's asker and its trace, and - when none is known", async () => {
    await fixture(async (file) => {
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.code).toBe(0);
      expect(human.text.trimEnd().split("\n").map((line) => line.split("  ").slice(0, 2).join("  "))).toEqual([
        "asked  Travel Desk, asked by Trip Planner in trace planner", "planner  Trip Planner", "wf  workflow chat-turn", "plain  -"
      ]);
      const json = JSON.parse((await invoke(["list", "--trace-file", file, "--json"])).text).traces;
      expect(json[0]).toMatchObject({ traceId: "asked", agent: { id: "travel-desk", name: "Travel Desk" },
        askedBy: { agentId: "trip-planner", agentName: "Trip Planner", runId: "run_planner", traceId: "planner" } });
      expect(json[1]).toMatchObject({ traceId: "planner", agent: { id: "trip-planner", name: "Trip Planner" } });
      expect(json[1]).not.toHaveProperty("askedBy");
      expect(json[2]).toMatchObject({ traceId: "wf", workflowId: "chat-turn" });
      expect(json[2]).not.toHaveProperty("agent");
      expect(json[3]).not.toHaveProperty("agent");
      expect(json[3]).not.toHaveProperty("workflowId");
    }, walk() as never);
  });

  it("file trace get explains an unmapped backlink without printing ask content", async () => {
    await fixture(async (file) => {
      const parent = await invoke(["get", "planner", "--trace-file", file]);
      const child = await invoke(["get", "asked", "--trace-file", file]);
      expect(parent.code).toBe(0); expect(child.code).toBe(0);
      expect(parent.text).toContain("agent.ask.finished  asked run run_desk\n");
      expect(child.text).toContain("agent.ask.received  asking internal agent run: run_planner; this file does not name an enclosing workflow run\n");
      expect(parent.text + child.text).not.toContain("PRIVATE_ANSWER");
      expect(JSON.parse((await invoke(["get", "planner", "--trace-file", file, "--json"])).text).events)
        .toContainEqual(expect.objectContaining({ data: { toRunId: "run_desk", answer: "PRIVATE_ANSWER" } }));
    }, [...walk(), ran("p2", "planner", "run_planner", 6, "agent.ask.finished", { toRunId: "run_desk", answer: "PRIVATE_ANSWER" })] as never);
  });

  it("step 7: file trace get names the workflow run an asking agent run ran in, when the file records the workflow step", async () => {
    await fixture(async (file) => {
      const child = await invoke(["get", "asked", "--trace-file", file]);
      expect(child.code).toBe(0);
      expect(child.text).toContain("agent.ask.received  asking workflow run (use with --run on the server): workflow_run_1 · internal agent run: run_planner\n");
    }, [...walk(), ran("w2", "wf", "workflow_run_1", 8, "workflow.step.finished", { nodeId: "trip-planner", runtimeRunId: "run_planner" })] as never);
  });

  // One scripted omega serve chat turn, trimmed to the events and fields that establish identity.
  const serveTraceFile = fileURLToPath(new URL("./__fixtures__/serve-chat-turn-trace.json", import.meta.url));
  async function expectServeWorkflowAgent(file: string, name: string | null) {
    const human = await invoke(["list", "--trace-file", file]);
    expect(human.code).toBe(0);
    expect(human.text).toContain(`  workflow trip-planner, ${name ?? "trip-planner"}  `);
    const json = await invoke(["list", "--trace-file", file, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.text).traces).toContainEqual(expect.objectContaining({
      workflowId: "trip-planner", agent: { id: "trip-planner", name }
    }));
  }

  it("names the agent on the workflow trace from a serve chat turn", async () => {
    await expectServeWorkflowAgent(serveTraceFile, "Trip Planner");
  });

  it.each([
    { source: "the step's runtime run", omit: ["agent.task.delegated"], name: "Trip Planner" },
    { source: "the delegation before the agent starts", omit: ["workflow.step.finished", "run.started"], name: "Trip Planner" },
    { source: "the delegation if the step's runtime run is missing", omit: ["run.started"], name: "Trip Planner" },
    { source: "the step's agent id when only the workflow events are present", omit: ["agent.task.delegated", "run.started"], name: null }
  ])("names a workflow's agent from $source", async ({ omit, name }) => {
    const events: ReturnType<typeof event>[] = JSON.parse(await readFile(serveTraceFile, "utf8"));
    await fixture((file) => expectServeWorkflowAgent(file, name), events.filter((entry) => !omit.includes(entry.kind)));
  });

  it.each([["a", "z"], ["z", "a"]])("prefers a workflow start on a timestamp tie (event ids %s and %s)", async (agentStart, workflowStart) => {
    await fixture(async (file) => {
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.code).toBe(0);
      expect(human.text).toContain("shared  workflow chat-turn, Trip Planner  ");
    }, [
      ran(workflowStart, "shared", "workflow_run_1", 1, "workflow.started", { workflowId: "chat-turn" }),
      ran(agentStart, "shared", "run_planner", 1, "run.started", { agentId: "trip-planner", agentName: "Trip Planner" })
    ]);
  });

  it("keeps the agent label when its run starts before the workflow", async () => {
    await fixture(async (file) => {
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.code).toBe(0);
      expect(human.text).toContain("shared  Trip Planner  ");
    }, [
      ran("a", "shared", "workflow_run_1", 2, "workflow.started", { workflowId: "chat-turn" }),
      ran("z", "shared", "run_planner", 1, "run.started", { agentId: "trip-planner", agentName: "Trip Planner" })
    ]);
  });

  it("names a known agent on a workflow-led trace", async () => {
    const trace = [
      ran("w1", "shared", "workflow_run_1", 1, "workflow.started", { workflowId: "chat-turn" }),
      ran("p1", "shared", "run_planner", 2, "run.started", { agentId: "trip-planner-v2", agentName: "Trip Planner" })
    ];
    await fixture(async (file) => {
      const human = await invoke(["list", "--trace-file", file]);
      expect(human.code).toBe(0);
      expect(human.text.trimEnd().split("  ").slice(0, 2).join("  ")).toBe("shared  workflow chat-turn, Trip Planner");
      const json = JSON.parse((await invoke(["list", "--trace-file", file, "--json"])).text).traces;
      expect(json[0]).toMatchObject({ traceId: "shared", workflowId: "chat-turn", agent: { id: "trip-planner-v2", name: "Trip Planner" } });
    }, trace as never);
  });
});
