// scale check: many `omega society run --route fixed` runs in ONE process against a real OpenAI-compatible
// HTTP stand-in on 127.0.0.1 (no mocked worker: every member call goes through the provider, the secret masking and
// the society dispatch plane). Every society must deliver every answer, the event loop must stay responsive, and no
// queue file may be left under .omega/societies.
// Defaults suit CI (50 societies x 4 tasks, 200 ms calls). Scale it with OMEGA_SOCIETY_SCALE_SOCIETIES,
// OMEGA_SOCIETY_SCALE_TASKS, OMEGA_SOCIETY_SCALE_LATENCY_MS and OMEGA_SOCIETY_SCALE_LAG_P99_MS (the lag bound).
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, registerKnownSecretValuesSource } from "@omega/core";
import { runSocietyRunSubcommand } from "./society-run-command.js";

const SOCIETIES = Number(process.env.OMEGA_SOCIETY_SCALE_SOCIETIES ?? 50);
const TASKS = Number(process.env.OMEGA_SOCIETY_SCALE_TASKS ?? 4);
const LATENCY_MS = Number(process.env.OMEGA_SOCIETY_SCALE_LATENCY_MS ?? 200);
// A burst of 50 starts measures about 0.5 s on a 16-vCPU host; before the fix, 250 societies stalled the loop for 4 s.
const LAG_P99_BOUND_MS = Number(process.env.OMEGA_SOCIETY_SCALE_LAG_P99_MS ?? 2_000);

type Json = Record<string, unknown>;
const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as Json)?.["text"] ?? "").join("")
      : "";

/** `TASK<id>:sum(a,b)` is answered `ANSWER<id>=<a+b>`. */
function solve(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(/TASK(\d+):sum\(([^)]*)\)/g)) {
    out.add(
      `ANSWER${match[1]}=${match[2]!
        .split(",")
        .map(Number)
        .reduce((a, b) => a + b, 0)}`,
    );
  }
  return [...out];
}

function reply(system: string, user: string, all: string): string {
  if (all.includes("You are the planner for a society of agents")) {
    const ids = [...system.matchAll(/^- id=([\w-]+) \|/gm)].map((match) => match[1]!);
    const tasks = [
      ...new Set([...user.matchAll(/TASK\d+:\w+\([^)]*\)/g)].map((match) => match[0])),
    ];
    const workers = ids.length > 1 ? ids.slice(1) : ids;
    const lanes = Math.max(1, Math.min(5, workers.length, tasks.length));
    const groups: string[][] = Array.from({ length: lanes }, () => []);
    tasks.forEach((task, index) => groups[index % lanes]!.push(task));
    const subtasks: Json[] = groups.map((group, index) => ({
      id: `subtask-${index + 1}`,
      objective: `Section ${index + 1}: compute ${group.join(" ")}`,
      role: "implement",
      owner: workers[index % workers.length],
      dependsOn: [],
      successCriterion: `section ${index + 1} written`,
    }));
    subtasks.push({
      id: `subtask-${lanes + 1}`,
      objective: "Package: join every section's ANSWER lines into the final answer",
      role: "package",
      owner: ids[0],
      dependsOn: subtasks.map((subtask) => subtask["id"]),
      successCriterion: "final answer written",
    });
    return JSON.stringify({
      mode: "society",
      rationale: "independent sections then one package",
      subtasks,
    });
  }
  if (all.includes("You staff a small specialist team"))
    return "researcher, analyst, writer, critic";
  if (all.includes("You design the team for one goal")) {
    const count = Number(/Propose exactly (\d+) role/.exec(system)?.[1] ?? 2);
    return JSON.stringify({
      roles: Array.from({ length: count }, (_, index) => ({
        name: `specialist ${index + 1}`,
        description: "covers the unmet part of the goal",
        required: true,
      })),
    });
  }
  const objective =
    /Complete subtask subtask-\d+: ([\s\S]*?)(?:\. Your role|$)/m.exec(system)?.[1] ?? "";
  const lines = [
    ...new Set([
      ...solve(objective),
      ...[...user.matchAll(/ANSWER\d+=\S+/g)].map((match) => match[0]),
    ]),
  ];
  return lines.length > 0
    ? `${lines.join("\n")}\nsection written; final answer written`
    : "Section written. Final answer written.";
}

function startStandIn(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Json;
      const messages = Array.isArray(body["messages"]) ? (body["messages"] as Json[]) : [];
      const system = messages
        .filter((m) => m["role"] === "system" || m["role"] === "developer")
        .map((m) => textOf(m["content"]))
        .join("\n");
      const user = messages
        .filter((m) => m["role"] === "user")
        .map((m) => textOf(m["content"]))
        .join("\n");
      const content = reply(system, user, messages.map((m) => textOf(m["content"])).join("\n"));
      const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
      setTimeout(
        () => {
          if (body["stream"] === true) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          } else {
            res.writeHead(200, { "content-type": "application/json" }).end(
              JSON.stringify({
                id: "c",
                object: "chat.completion",
                choices: [
                  { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
                ],
                usage,
              }),
            );
          }
        },
        LATENCY_MS + Math.floor(Math.random() * Math.max(1, LATENCY_MS / 4)),
      );
    });
  });
  server.keepAliveTimeout = 65_000;
  return new Promise((resolve) =>
    server.listen({ port: 0, host: "127.0.0.1", backlog: 65_535 }, () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` });
    }),
  );
}

let standIn: { server: http.Server; baseUrl: string };
let unregister: () => void;
beforeAll(async () => {
  standIn = await startStandIn();
  // As in the real CLI, a secret source is registered, so masking runs its source-backed path on every call.
  unregister = registerKnownSecretValuesSource(() => ["standin-local-secret-value-0123456789"]);
});
afterAll(async () => {
  unregister();
  await new Promise((resolve) => standIn.server.close(resolve));
});

describe("omega society run at scale in one process", () => {
  it(`${SOCIETIES} fixed-route societies x ${TASKS} tasks all deliver against a real HTTP stand-in`, async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openai:standin",
      model: "standin",
      baseUrl: standIn.baseUrl,
      apiKey: "standin-local-key-value",
    });
    const previousCwd = process.cwd();
    const cwd = mkdtempSync(path.join(tmpdir(), "omega-ref2437-scale-"));
    process.chdir(cwd);
    const lag = monitorEventLoopDelay({ resolution: 10 });
    try {
      const runOne = async (society: number) => {
        const tasks: string[] = [];
        const expected: string[] = [];
        for (let task = 0; task < TASKS; task += 1) {
          const id = society * 1000 + task;
          const a = (society * 7 + task * 13) % 997;
          const b = (society * 11 + task * 5) % 991;
          tasks.push(`TASK${id}:sum(${a},${b})`);
          expected.push(`ANSWER${id}=${a + b}`);
        }
        let out = "";
        const io = {
          stdout: {
            write: (chunk: string) => {
              out += chunk;
              return true;
            },
          },
          stderr: { write: () => true },
          env: {},
          resolveModel: async () => ({ ok: true as const, provider, model: "standin" }),
        };
        const code = await runSocietyRunSubcommand(
          [
            "--goal",
            `Society scale-${society}: solve every task. UNITS=${TASKS} ${tasks.join(" ")}`,
            "--route",
            "fixed",
            "--json",
          ],
          io,
        );
        const report = JSON.parse(out) as { deliverable?: boolean; result?: string };
        const answers = new Set(
          [...(report.result ?? "").matchAll(/ANSWER\d+=\d+/g)].map((match) => match[0]),
        );
        return {
          code,
          deliverable: report.deliverable === true,
          missing: expected.filter((answer) => !answers.has(answer)).length,
        };
      };
      // One run first loads the route's modules, so the lag measured below is the load of the societies, not start-up.
      expect((await runOne(SOCIETIES)).deliverable).toBe(true);
      lag.enable();
      const results = await Promise.all(
        Array.from({ length: SOCIETIES }, (_, society) => runOne(society)),
      );
      lag.disable();
      const p99Ms = lag.percentile(99) / 1e6;
      console.log(
        JSON.stringify({
          societies: SOCIETIES,
          tasks: TASKS,
          latencyMs: LATENCY_MS,
          delivered: results.filter((r) => r.deliverable).length,
          lagP99Ms: Math.round(p99Ms),
          lagMaxMs: Math.round(lag.max / 1e6),
        }),
      );
      expect(results.filter((result) => result.code !== 0 || !result.deliverable)).toEqual([]);
      expect(results.reduce((sum, result) => sum + result.missing, 0)).toBe(0);
      expect(p99Ms).toBeLessThan(LAG_P99_BOUND_MS);
      // The CLI keeps each run's work queue in memory: no run file is written, so none can be left behind.
      const societies = path.join(cwd, ".omega", "societies");
      expect(existsSync(societies) ? readdirSync(societies) : []).toEqual([]);
    } finally {
      lag.disable();
      process.chdir(previousCwd);
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 300_000);
});
