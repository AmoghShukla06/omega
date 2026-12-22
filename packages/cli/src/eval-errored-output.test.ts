import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { evalAllErroredCasesLine, evalCaseLine, evalErroredResultLine, evalErrorSummaryLines, evalModelCallFix, evalSuiteVerdict } from "./cli-main.js";
import { NOT_A_VARIABLE_NAME } from "./environment-variable-name.js";

/**
 * UX walk E5/E6: `omega eval --provider chat-completions` against a model that answers 401 or 403 read as a failed
 * judgement, with nothing on what to do next. A case whose model call failed now reads `errored`, the result line says
 * no case was judged, and one `Fix:` line names the key variable and the endpoint (protocol and host only: r10, a
 * gateway can carry a token in the path).
 */
describe("omega eval when the model call fails", { timeout: 30_000 }, () => {
  const syntheticKey = "sk-synthetic-evalerrored-0000000000";
  let tmp: string;
  let previousCwd: string;
  const servers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-errored-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OMEGA_MODEL_BASE_URL", "");
    await writeFile("omega.agent.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" }));
    await writeFile("omega.remote.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "omega-gateway" }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-desk",
      cases: ["one", "two", "three"].map((id) => ({ id, input: `Where is order ${id}?`, judges: [{ kind: "output.contains", params: { text: "shipped" } }] }))
    }));
    // The echo provider answers "Echo: <input>", so this suite passes every case with no model call at all.
    await writeFile("omega.pass.json", JSON.stringify({
      id: "order-desk-pass",
      cases: ["one", "two", "three"].map((id) => ({ id, input: `Where is order ${id}?`, judges: [{ kind: "output.contains", params: { text: "Echo" } }] }))
    }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) await servers.pop()!();
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  /** A model at http://127.0.0.1:<port>/v1 that answers every request with `handler`. */
  async function model(handler: (body: string, request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
    const server = createServer(async (request, response) => handler(await readBody(request), request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  /** Answers with `status` and a body that echoes the bearer it was sent, as a provider's "Incorrect API key" does. */
  const refusing = (status: number) => (_body: string, request: IncomingMessage, response: ServerResponse) => {
    const sent = String(request.headers.authorization ?? "").split("Bearer ").join("");
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${sent}` } }));
  };

  const evalArgs = (baseUrl: string, suite = "omega.eval.json") => ["eval", "--spec", "omega.remote.json", "--suite", suite, "--provider", "chat-completions",
    "--base-url", baseUrl, "--model", "fake-1"];

  describe("every case errored (a 401 with no key: walk E5)", () => {
    it("reads errored, not failed, says no case was judged in one case line, and the Fix names the variable to set and the endpoint", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli(evalArgs(baseUrl));
      expect(r.code).toBe(1);
      const lines = r.stdout.split("\n");
      expect(lines).toContain("Result: errored (the model call failed for all 3 cases, so none was judged)");
      // Every case errored the same way: one line names them all, with no trace ids (an errored case's traceId is a
      // record id, not the failed run's).
      expect(lines.filter((line) => line.startsWith("- "))).toEqual(["- one, two, three: errored; the model call failed, so none was judged"]);
      expect(r.stdout).not.toContain("trace=");
      expect(r.stdout).not.toContain("so the case was not judged");
      expect(r.stdout).not.toContain("failed: output.contains");
      expect(r.stdout).not.toContain("; errored");
      expect(lines.filter((line) => line.startsWith("Error: "))).toHaveLength(1);
      expect(r.stdout).toContain("(3 of 3 cases)");
      expect(lines.filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: no API key was sent. Set OMEGA_MODEL_API_KEY to a key that ${hostOf(baseUrl)} accepts, then re-run.`
      ]);
      // The Fix line comes once, after the Error line.
      expect(lines.findIndex((line) => line.startsWith("Fix: "))).toBeGreaterThan(lines.findIndex((line) => line.startsWith("Error: ")));
    });

    it("warns on stderr, in one line, that the key variable is not set", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli(evalArgs(baseUrl));
      expect(r.stderr.split("\n")).toContain("Warning: OMEGA_MODEL_API_KEY is not set; sending requests without a key.");
      expect(r.stderr).not.toContain("No API key in");
      expect(r.stdout).not.toContain("Warning:");
    });

    it("names the --api-key-env variable in the Fix when that one is unset", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli([...evalArgs(baseUrl), "--api-key-env", "SYNTHETIC_EVAL_ERRORED_KEY_NEVER_SET"]);
      expect(r.stdout.split("\n").filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: no API key was sent. Set SYNTHETIC_EVAL_ERRORED_KEY_NEVER_SET to a key that ${hostOf(baseUrl)} accepts, then re-run.`
      ]);
    });

    it("--json adds status errored and the fix right after suite, keeping every other key", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: { id: string; passed: boolean; error?: string }[] };
      expect(Object.keys(parsed).slice(0, 5)).toEqual(["provider", "spec", "suite", "status", "fix"]);
      expect(parsed.status).toBe("errored");
      expect(parsed.fix).toBe(`no API key was sent. Set OMEGA_MODEL_API_KEY to a key that ${hostOf(baseUrl)} accepts, then re-run.`);
      expect(parsed.passed).toBe(false);
      expect(parsed.cases.map((entry) => entry.id)).toEqual(["one", "two", "three"]);
      expect(parsed.cases.every((entry) => typeof entry.error === "string" && entry.error.includes("401"))).toBe(true);
    });

    it("--json names the spec when the suite has no name, counts erroredCases after failedCases, and gives each case a status (walk E6)", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: Array<Record<string, unknown>> };
      expect(parsed.name).toBe("Order desk");
      // Errored is not failed (freeze walk E6): failedCases counts only judged cases that failed, so passedCases,
      // failedCases and erroredCases add up to the cases; the suite's passed stays false and the exit code 1.
      expect([parsed.passed, parsed.passedCases, parsed.failedCases, parsed.erroredCases]).toEqual([false, 0, 0, 3]);
      const keys = Object.keys(parsed);
      expect(keys[keys.indexOf("failedCases") + 1]).toBe("erroredCases");
      expect(keys.filter((key) => key === "erroredCases")).toHaveLength(1);
      expect(parsed.cases.map((entry) => entry.status)).toEqual(["errored", "errored", "errored"]);
      expect(parsed.cases.map((entry) => entry.passed)).toEqual([false, false, false]);
    });

    it("--json reads an errored case's judges as skipped: passed and score null, never a failed judgement (freeze walk E6)", async () => {
      const baseUrl = await model(refusing(401));
      const r = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as { cases: Array<{ judges: Array<Record<string, unknown>> }> };
      const judges = parsed.cases.flatMap((entry) => entry.judges);
      expect(judges).toHaveLength(3);
      for (const judge of judges) {
        expect(judge.id).toBe("output.contains");
        expect([judge.passed, judge.skipped, judge.score]).toEqual([null, true, null]);
        const keys = Object.keys(judge);
        expect(keys[keys.indexOf("passed") + 1]).toBe("skipped");
      }
    });
  });

  describe("a key the model refuses (walk E6)", () => {
    it("401: the Fix says the endpoint refused the key in the variable, and never prints the key, even when the body echoes it", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model(refusing(401));
      const r = await runCli(evalArgs(baseUrl));
      expect(r.code).toBe(1);
      expect(r.stderr).not.toContain("is not set; sending requests without a key");
      expect(r.stderr).not.toContain("No API key");
      const lines = r.stdout.split("\n");
      expect(lines).toContain("Result: errored (the model call failed for all 3 cases, so none was judged)");
      expect(lines.filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: ${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`
      ]);
      expect(r.stdout + r.stderr).not.toContain(syntheticKey);
      expect(r.stdout + r.stderr).not.toContain("evalerrored");
    });

    it("403 gets the same Fix line", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model(refusing(403));
      const r = await runCli(evalArgs(baseUrl));
      expect(r.stdout.split("\n").filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: ${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`
      ]);
      expect(r.stdout + r.stderr).not.toContain(syntheticKey);
    });

    it("--json carries status errored and the fix, and never the key", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model(refusing(401));
      const r = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(Object.keys(parsed).slice(0, 5)).toEqual(["provider", "spec", "suite", "status", "fix"]);
      expect(parsed.status).toBe("errored");
      expect(parsed.fix).toBe(`${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`);
      expect(r.stdout + r.stderr).not.toContain(syntheticKey);
      expect(r.stdout + r.stderr).not.toContain("evalerrored");
    });
  });

  describe("errors that are not a refused key", () => {
    it("a 500 reads errored, with the Error line and no Fix line, and --json has no fix", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model((_body, _request, response) => {
        response.writeHead(500, { "content-type": "application/json", "retry-after": "0" });
        response.end(JSON.stringify({ error: { message: "synthetic upstream fault" } }));
      });
      const r = await runCli(evalArgs(baseUrl));
      expect(r.code).toBe(1);
      const lines = r.stdout.split("\n");
      expect(lines).toContain("Result: errored (the model call failed for all 3 cases, so none was judged)");
      expect(lines.filter((line) => line.startsWith("Error: "))).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith("- "))).toEqual(["- one, two, three: errored; the model call failed, so none was judged"]);
      expect(lines.filter((line) => line.startsWith("Fix: "))).toEqual([]);
      const json = await runCli([...evalArgs(baseUrl), "--json"]);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
      expect(parsed.status).toBe("errored");
      expect(Object.keys(parsed)).not.toContain("fix");
      expect(Object.keys(parsed).slice(0, 4)).toEqual(["provider", "spec", "suite", "status"]);
    }, 60_000);
  });

  describe("some cases errored, not all", () => {
    it("keeps today's result line plus how many errored, and the cases that ran keep today's bytes", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      // Case "two" gets an answer; the others get a 401.
      const baseUrl = await model((body, request, response) => {
        if (!body.includes("order two")) return refusing(401)(body, request, response);
        answer(body, response, "Order two is shipped.");
      });
      const r = await runCli(evalArgs(baseUrl));
      expect(r.code).toBe(1);
      expect(r.stdout).toMatch(/^Result: errored \(1\/3 cases, score \d\.\d{3}; 2 errored\)$/mu);
      expect(r.stdout).toMatch(/^- two: passed score=1\.000 trace=\S+$/mu);
      expect(r.stdout).toMatch(/^- one: errored trace=\S+; the model call failed, so the case was not judged$/mu);
      expect(r.stdout).toMatch(/^- three: errored trace=\S+; the model call failed, so the case was not judged$/mu);
      expect(r.stdout).toContain("(2 of 3 cases)");
      expect(r.stdout.split("\n").filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: ${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`
      ]);
      const json = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(json.code).toBe(1);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown> & { cases: Array<Record<string, unknown>> };
      expect(parsed.status).toBe("errored");
      expect(Object.keys(parsed).slice(0, 5)).toEqual(["provider", "spec", "suite", "status", "fix"]);
      expect([parsed.passedCases, parsed.failedCases, parsed.erroredCases]).toEqual([1, 0, 2]);
      expect(parsed.cases.map((entry) => [entry.id, entry.status])).toEqual([["one", "errored"], ["two", "passed"], ["three", "errored"]]);
    });

    it("--json counts one passed, one failed and one errored case apart, adding up to the cases; only the errored case's judges are skipped (freeze walk E6)", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      // "two" passes its judge, "one" gets an answer that fails it, "three" gets a 401.
      const baseUrl = await model((body, request, response) => {
        if (body.includes("order three")) return refusing(401)(body, request, response);
        answer(body, response, body.includes("order two") ? "Order two is shipped." : "Order one is still packing.");
      });
      const text = await runCli(evalArgs(baseUrl));
      expect(text.code).toBe(1);
      expect(text.stdout).toMatch(/^Result: failed \(1\/3 cases, score \d\.\d{3}; 1 errored\)$/mu);
      const r = await runCli([...evalArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: Array<{ id: string; status: string; passed: boolean; judges: Array<Record<string, unknown>> }> };
      expect([parsed.status, parsed.passed]).toEqual(["failed", false]);
      expect([parsed.passedCases, parsed.failedCases, parsed.erroredCases]).toEqual([1, 1, 1]);
      expect((parsed.passedCases as number) + (parsed.failedCases as number) + (parsed.erroredCases as number)).toBe(parsed.cases.length);
      const byId = Object.fromEntries(parsed.cases.map((entry) => [entry.id, entry]));
      expect([byId.one!.status, byId.two!.status, byId.three!.status]).toEqual(["failed", "passed", "errored"]);
      // A judged case keeps its judges as they were: a boolean passed, a numeric score, no skipped key.
      expect(byId.one!.judges.map((judge) => [judge.passed, judge.score, "skipped" in judge])).toEqual([[false, 0, false]]);
      expect(byId.two!.judges.map((judge) => [judge.passed, judge.score, "skipped" in judge])).toEqual([[true, 1, false]]);
      expect(byId.three!.judges.map((judge) => [judge.passed, judge.score, judge.skipped])).toEqual([[null, null, true]]);
    });

    it("--json reads the judges of a conversation turn that errored as skipped, and keeps a judged turn's judges (lens 16257 P3-1)", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      await writeFile("omega.turns.json", JSON.stringify({
        id: "order-desk-turns",
        cases: [{ id: "talk", turns: [{ input: "Where is order one?" }, { input: "And order two?" }], judges: [{ kind: "output.contains", params: { text: "shipped" } }] }]
      }));
      // Turn 1 is answered and passes its judge; turn 2 gets a 401, so the case errored.
      const baseUrl = await model((body, request, response) => {
        if (body.includes("order two")) return refusing(401)(body, request, response);
        answer(body, response, "Order one is shipped.");
      });
      const r = await runCli([...evalArgs(baseUrl, "omega.turns.json"), "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: Array<{ status: string; judges: Array<Record<string, unknown>>; turns: Array<{ turn: number; error?: string; judges: Array<Record<string, unknown>> }> }> };
      expect([parsed.passedCases, parsed.failedCases, parsed.erroredCases]).toEqual([0, 0, 1]);
      const talk = parsed.cases[0]!;
      expect(talk.status).toBe("errored");
      expect(talk.judges.map((judge) => [judge.passed, judge.skipped, judge.score])).toEqual([[null, true, null]]);
      expect(talk.turns.map((turn) => [turn.turn, typeof turn.error])).toEqual([[1, "undefined"], [2, "string"]]);
      // The judged turn keeps its real result; the turn that errored was never judged.
      expect(talk.turns[0]!.judges.map((judge) => [judge.passed, judge.score, "skipped" in judge])).toEqual([[true, 1, false]]);
      expect(talk.turns[1]!.judges.map((judge) => [judge.passed, judge.skipped, judge.score])).toEqual([[null, true, null]]);
    });

    it("--json keeps a repeated case with an errored run as failed, as the text output does: judged on its other runs (lens 16257 P3-2)", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      await writeFile("omega.one.json", JSON.stringify({
        id: "order-desk-one",
        cases: [{ id: "one", input: "Where is order one?", judges: [{ kind: "output.contains", params: { text: "shipped" } }] }]
      }));
      // Of the two runs, the first request gets a 401 and the other is answered.
      let requests = 0;
      const baseUrl = await model((body, request, response) => {
        requests += 1;
        if (requests === 1) return refusing(401)(body, request, response);
        answer(body, response, "Order one is shipped.");
      });
      const r = await runCli([...evalArgs(baseUrl, "omega.one.json"), "--repeats", "2", "--json"]);
      expect(r.code).toBe(1);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: Array<{ status: string; passed: boolean; judges: Array<Record<string, unknown>> }> };
      expect(parsed.status).toBe("failed");
      expect([parsed.passedCases, parsed.failedCases, parsed.erroredCases]).toEqual([0, 1, 0]);
      expect((parsed.passedCases as number) + (parsed.failedCases as number) + (parsed.erroredCases as number)).toBe(parsed.cases.length);
      expect([parsed.cases[0]!.status, parsed.cases[0]!.passed]).toEqual(["failed", false]);
      for (const judge of parsed.cases[0]!.judges) {
        expect(typeof judge.passed).toBe("boolean");
        expect("skipped" in judge).toBe(false);
      }
    });
  });

  describe("no case errored: today's bytes", () => {
    it("a failed judgement keeps its result and case lines, prints no Fix, and --json says failed with no fix", async () => {
      const r = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"]);
      expect(r.code).toBe(1);
      const lines = r.stdout.split("\n");
      expect(lines).toContain("Result: failed (0/3 cases, score 0.000)");
      expect(r.stdout).toMatch(/^- one: failed score=0\.000 trace=\S+; failed: output\.contains$/mu);
      expect(r.stdout).not.toContain("errored");
      expect(lines.filter((line) => line.startsWith("Fix: ") || line.startsWith("Error: "))).toEqual([]);
      const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json"]);
      expect(json.code).toBe(1);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
      expect(parsed.status).toBe("failed");
      expect(Object.keys(parsed)).not.toContain("fix");
      const known = ["provider", "spec", "suite", "status", "id", "name", "passed", "score", "passedCases", "failedCases", "cases"];
      expect(Object.keys(parsed).filter((key) => known.includes(key))).toEqual(known);
      expect(parsed.erroredCases).toBe(0);
      expect((parsed.cases as Array<Record<string, unknown>>).map((entry) => entry.status)).toEqual(["failed", "failed", "failed"]);
    });

    it("a passing suite keeps today's result line, and --json says passed", async () => {
      const r = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.pass.json"]);
      expect(r.code ?? 0).toBe(0);
      expect(r.stdout.split("\n")).toContain("Result: passed (3/3 cases, score 1.000)");
      expect(r.stdout).toMatch(/^- one: passed score=1\.000 trace=\S+$/mu);
      const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.pass.json", "--json"]);
      const parsed = JSON.parse(json.stdout) as Record<string, unknown>;
      expect(parsed.status).toBe("passed");
      expect(parsed.passed).toBe(true);
      expect(Object.keys(parsed)).not.toContain("fix");
      expect(parsed.erroredCases).toBe(0);
      expect((parsed.cases as Array<Record<string, unknown>>).map((entry) => entry.status)).toEqual(["passed", "passed", "passed"]);
    });

    it("--json keeps a suite's own name", async () => {
      await writeFile("omega.named.json", JSON.stringify({
        id: "order-desk-named",
        name: "Synthetic named suite",
        cases: [{ id: "one", input: "Where is order one?", judges: [{ kind: "output.contains", params: { text: "Echo" } }] }]
      }));
      const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.named.json", "--json"]);
      expect((JSON.parse(json.stdout) as Record<string, unknown>).name).toBe("Synthetic named suite");
    });
  });

  describe("the endpoint in the Fix line", () => {
    it("drops a ?key= query from --base-url, everywhere", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model(refusing(401));
      const withQuery = `${baseUrl}?key=SynthQueryProbe`;
      const r = await runCli(evalArgs(withQuery));
      expect(r.stdout.split("\n").filter((line) => line.startsWith("Fix: "))).toEqual([
        `Fix: ${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`
      ]);
      expect(r.stdout + r.stderr).not.toContain("SynthQueryProbe");
      const json = await runCli([...evalArgs(withQuery), "--json"]);
      expect(json.stdout + json.stderr).not.toContain("SynthQueryProbe");
      expect((JSON.parse(json.stdout) as Record<string, unknown>).fix).toBe(`${hostOf(baseUrl)} refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.`);
    });

    it("never prints userinfo or a query from --base-url, in text or --json", async () => {
      vi.stubEnv("OMEGA_MODEL_API_KEY", syntheticKey);
      const baseUrl = await model(refusing(401));
      const withSecrets = baseUrl.split("http://").join("http://synthuser:SynthUserinfoProbe@") + "?key=SynthQueryProbe";
      for (const extra of [[], ["--json"]]) {
        const r = await runCli([...evalArgs(withSecrets), ...extra]);
        expect(r.stdout + r.stderr).not.toContain("SynthUserinfoProbe");
        expect(r.stdout + r.stderr).not.toContain("SynthQueryProbe");
        expect(r.stdout + r.stderr).not.toContain(syntheticKey);
      }
    });
  });

  /**
   * fi-sec r9 P3 (a): the key eval sends is masked by its value, whatever its variable is called. A synthetic, prefix-less,
   * hex-only key (no shape rule knows it) in MY_VAR (not a credential-named variable, so not masked as one).
   */
  describe("the key it sent, from a variable whose name is not a credential's", () => {
    const hexKey = "0a1b2c3d".repeat(5);
    const keyArgs = (baseUrl: string) => [...evalArgs(baseUrl), "--api-key-env", "MY_VAR"];

    it("is a synthetic 40-character hex-only key", () => {
      expect(hexKey).toMatch(/^[0-9a-f]{40}$/u);
    });

    it("a 401 body that echoes it: never in stdout or stderr, and [redacted] is in the Error line", async () => {
      vi.stubEnv("MY_VAR", hexKey);
      const baseUrl = await model(refusing(401));
      const r = await runCli(keyArgs(baseUrl));
      expect(r.code).toBe(1);
      const lines = r.stdout.split("\n");
      expect(lines).toContain("Result: errored (the model call failed for all 3 cases, so none was judged)");
      const errorLines = lines.filter((line) => line.startsWith("Error: "));
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toContain("[redacted]");
      expect(errorLines[0]).toContain("(3 of 3 cases)");
      expect(r.stdout + r.stderr).not.toContain(hexKey);
    });

    it("a 401 body that echoes it: never in --json, and [redacted] is in each case's error", async () => {
      vi.stubEnv("MY_VAR", hexKey);
      const baseUrl = await model(refusing(401));
      const r = await runCli([...keyArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(hexKey);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown> & { cases: { id: string; error?: string }[] };
      expect(parsed.status).toBe("errored");
      expect(parsed.cases.map((entry) => entry.id)).toEqual(["one", "two", "three"]);
      expect(parsed.cases.every((entry) => typeof entry.error === "string" && entry.error.includes("401") && entry.error.includes("[redacted]"))).toBe(true);
    });

    it("a model answer that repeats it: never in --json, whatever string carries it", async () => {
      vi.stubEnv("MY_VAR", hexKey);
      const baseUrl = await model((body, _request, response) => answer(body, response, `Your key is ${hexKey}; the order is pending.`));
      const r = await runCli([...keyArgs(baseUrl), "--json"]);
      expect(r.code).toBe(1);
      expect(r.stdout + r.stderr).not.toContain(hexKey);
      expect(r.stdout).toContain("[redacted]");
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(parsed.status).toBe("failed");
      expect(Object.keys(parsed)).not.toContain("fix");
    });

    it("with no key set, nothing changes: the Error line is the case's error as --json carries it, with nothing masked", async () => {
      vi.stubEnv("MY_VAR", "");
      const baseUrl = await model(refusing(401));
      const r = await runCli(keyArgs(baseUrl));
      expect(r.code).toBe(1);
      expect(r.stderr.split("\n")).toContain("Warning: MY_VAR is not set; sending requests without a key.");
      const json = await runCli([...keyArgs(baseUrl), "--json"]);
      const parsed = JSON.parse(json.stdout) as { cases: { error?: string }[] };
      const error = parsed.cases[0]?.error;
      expect(typeof error).toBe("string");
      expect(error).toContain("Incorrect API key provided");
      expect(error).not.toContain("[redacted]");
      expect(parsed.cases.every((entry) => entry.error === error)).toBe(true);
      expect(r.stdout.split("\n").filter((line) => line.startsWith("Error: "))).toEqual([`Error: ${String(error)} (3 of 3 cases)`]);
    });
  });
});

describe("evalModelCallFix", () => {
  const refused = ["Model provider omega-gateway failed: 401 {\"error\":{\"message\":\"Unauthorized\"}}"];

  it("reduces --base-url to protocol and host: no userinfo, path, query or fragment", () => {
    const baseUrl = "http://synthuser:SynthUserinfoProbe@127.0.0.1:9/v1?key=SynthQueryProbe#SynthFragmentProbe";
    expect(evalModelCallFix(refused, { keyVariable: "OMEGA_MODEL_API_KEY", keySent: true, baseUrl }))
      .toBe("http://127.0.0.1:9 refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.");
    expect(evalModelCallFix(refused, { keyVariable: "OMEGA_MODEL_API_KEY", keySent: false, baseUrl }))
      .toBe("no API key was sent. Set OMEGA_MODEL_API_KEY to a key that http://127.0.0.1:9 accepts, then re-run.");
  });

  it("prints http://127.0.0.1:9 for http://127.0.0.1:9/v1?key=x (fi-sec r9 P3 b)", () => {
    expect(evalModelCallFix(refused, { keyVariable: "OMEGA_MODEL_API_KEY", keySent: true, baseUrl: "http://127.0.0.1:9/v1?key=x" }))
      .toBe("http://127.0.0.1:9 refused the key in OMEGA_MODEL_API_KEY. Check that key and --base-url, then re-run.");
  });

  it("never prints the path, where some gateways carry a token", () => {
    const baseUrl = "https://gateway.example.test:8443/tenant/SynthPathTokenProbe/v1";
    for (const keySent of [true, false]) {
      const fix = evalModelCallFix(refused, { keyVariable: "OMEGA_MODEL_API_KEY", keySent, baseUrl });
      expect(fix).toContain("https://gateway.example.test:8443 ");
      expect(fix).not.toContain("SynthPathTokenProbe");
      expect(fix).not.toContain("/tenant");
      expect(fix).not.toContain("/v1");
    }
  });

  it("says the model endpoint when --base-url is missing or does not parse", () => {
    const contexts: Array<Parameters<typeof evalModelCallFix>[1]> = [
      { keyVariable: "SYNTHETIC_EVAL_KEY", keySent: false },
      { keyVariable: "SYNTHETIC_EVAL_KEY", keySent: false, baseUrl: "not a url" }
    ];
    for (const context of contexts) {
      expect(evalModelCallFix(refused, context)).toBe("no API key was sent. Set SYNTHETIC_EVAL_KEY to a key that the model endpoint accepts, then re-run.");
    }
    expect(evalModelCallFix(refused, { keyVariable: "SYNTHETIC_EVAL_KEY", keySent: true, baseUrl: "" }))
      .toBe("the model endpoint refused the key in SYNTHETIC_EVAL_KEY. Check that key and --base-url, then re-run.");
  });

  it("answers only a 401 or a 403, and only for chat-completions (a context)", () => {
    const context = { keyVariable: "OMEGA_MODEL_API_KEY", keySent: true, baseUrl: "http://127.0.0.1:9/v1" };
    expect(evalModelCallFix(["Model provider omega-gateway failed: 403 {}"], context)).toBeDefined();
    expect(evalModelCallFix(["Model provider omega-gateway failed: 500 {}", "fetch failed"], context)).toBeUndefined();
    expect(evalModelCallFix([], context)).toBeUndefined();
    expect(evalModelCallFix(refused, undefined)).toBeUndefined();
  });

  it("never prints a key variable name that is not shaped like one", () => {
    const keyVariable = "sk-synthetic-notavariable-0000000000";
    const fix = evalModelCallFix(refused, { keyVariable, keySent: false });
    expect(fix).toContain(NOT_A_VARIABLE_NAME);
    expect(fix).not.toContain("notavariable");
  });
});

/** A chat completion that says `text`, streamed when the request asks for a stream. */
function answer(body: string, response: ServerResponse, text: string): void {
  const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
  if (stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
}

/** What the Fix line prints for `url`: its protocol and host only (r10: never the path, a query or userinfo). */
function hostOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}`;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}

/**
 * Lens P3s on r9: a repeated case is judged on its other runs, so it keeps today's line with `; errored`; and only a
 * model or provider failure is called "the model call failed" (a budget stop or a tool throw is "the run failed").
 */
describe("evalCaseLine and evalSuiteVerdict", () => {
  const base = { input: "Where is order one?", passed: false, score: 0, runId: "run_synthetic", traceId: "trace_synthetic", judgeSpecs: [], traceEvents: [] };
  const judge = { id: "output.contains", kind: "output.contains", passed: false, score: 0, required: true, reason: "x" };
  const modelError = "Model provider omega-gateway failed: 401 {\"error\":{\"message\":\"Unauthorized\"}}";
  const caseOf = (fields: Record<string, unknown>) => ({ ...base, id: "one", judgeResults: [judge], ...fields }) as unknown as Parameters<typeof evalCaseLine>[0];

  it("a model or provider failure reads errored and says the model call failed", () => {
    expect(evalCaseLine(caseOf({ error: modelError }))).toBe("- one: errored trace=trace_synthetic; the model call failed, so the case was not judged");
  });

  it("any other run failure reads errored and says the run failed", () => {
    expect(evalCaseLine(caseOf({ error: "spend budget reached" }))).toBe("- one: errored trace=trace_synthetic; the run failed, so the case was not judged");
  });

  it("a repeated case with an errored run keeps today's line, with ; errored before the runs", () => {
    const repeats = { runs: 3, passedRuns: 2, stddevScore: 0.471 };
    expect(evalCaseLine(caseOf({ error: modelError, repeats })))
      .toBe("- one: failed score=0.000 trace=trace_synthetic; failed: output.contains; errored; runs passed 2/3, score stddev 0.471");
  });

  it("a case with no error keeps today's bytes", () => {
    expect(evalCaseLine(caseOf({}))).toBe("- one: failed score=0.000 trace=trace_synthetic; failed: output.contains");
  });

  it("the suite is errored when a case errored and no judged case failed, and names the run when one failure is not the model's", () => {
    const suite = (cases: ReadonlyArray<Parameters<typeof evalCaseLine>[0]>) => ({ passed: false, caseResults: cases }) as unknown as Parameters<typeof evalSuiteVerdict>[0];
    expect(evalSuiteVerdict(suite([caseOf({ error: modelError }), caseOf({ error: modelError })]))).toBe("errored");
    expect(evalSuiteVerdict(suite([caseOf({ error: modelError, repeats: { runs: 3, passedRuns: 2, stddevScore: 0.471 } })]))).toBe("failed");
    expect(evalSuiteVerdict(suite([caseOf({ error: modelError }), caseOf({})]))).toBe("failed");
    expect(evalErroredResultLine(suite([caseOf({ error: modelError }), caseOf({ error: modelError })])))
      .toBe("Result: errored (the model call failed for all 2 cases, so none was judged)");
    expect(evalErroredResultLine(suite([caseOf({ error: modelError }), caseOf({ error: "spend budget reached" })])))
      .toBe("Result: errored (the run failed for all 2 cases, so none was judged)");
  });
});

/**
 * r10 lens P2: core's chat-completions provider already masks the key it sent in a 401 echo, so the e2e tests above pin
 * that (regression pins). This one pins the CLI's own pass on the Error lines, for any error text that carries the key.
 */
describe("evalErrorSummaryLines masks the key it sent", () => {
  const key = "0f1e2d3c".repeat(5); // synthetic, hex only, 40 characters
  const suite = (errors: readonly string[]) =>
    ({ caseResults: errors.map((error, index) => ({ id: `case-${String(index)}`, error })) }) as unknown as Parameters<typeof evalErrorSummaryLines>[0];

  it("replaces the key in each Error line, whatever text carries it", () => {
    const lines = evalErrorSummaryLines(suite([`tool failed: upstream said key ${key} is revoked`]), key);
    expect(lines.join("\n")).not.toContain(key);
    expect(lines.join("\n")).toContain("[redacted]");
  });

  it("groups two cases whose errors differ only by the key into one line", () => {
    const lines = evalErrorSummaryLines(suite([`refused ${key}`, `refused ${key}`]), key);
    expect(lines.filter((line) => line.startsWith("Error: "))).toEqual(["Error: refused [redacted] (2 of 2 cases)"]);
  });

  it("with no key given, keeps today's line", () => {
    expect(evalErrorSummaryLines(suite(["Model provider omega-gateway failed: 500 busy"]))).toEqual(["", "Error: Model provider omega-gateway failed: 500 busy (1 of 1 cases)"]);
  });
});

/**
 * Walk 2 E5/E6: when every case errored with the same masked message, one case line names them all, with no trace ids
 * (an errored case's traceId is a record id, not the failed run's). Anything else keeps r9's per-case lines.
 */
describe("evalAllErroredCasesLine", () => {
  const base = { input: "Where is order one?", passed: false, score: 0, runId: "run_synthetic", traceId: "trace_synthetic", judgeSpecs: [], traceEvents: [] };
  const judge = { id: "output.contains", kind: "output.contains", passed: false, score: 0, required: true, reason: "x" };
  const modelError = "Model provider omega-gateway failed: 401 {\"error\":{\"message\":\"Unauthorized\"}}";
  const caseOf = (id: string, fields: Record<string, unknown>) => ({ ...base, id, judgeResults: [judge], ...fields }) as unknown as Parameters<typeof evalCaseLine>[0];
  const suite = (cases: ReadonlyArray<Parameters<typeof evalCaseLine>[0]>) => ({ passed: false, caseResults: cases }) as unknown as Parameters<typeof evalAllErroredCasesLine>[0];

  it("names every case once, says the model call failed, and prints no trace id", () => {
    const line = evalAllErroredCasesLine(suite(["one", "two", "three"].map((id) => caseOf(id, { error: modelError }))));
    expect(line).toBe("- one, two, three: errored; the model call failed, so none was judged");
  });

  it("one case alone gets the same shape", () => {
    expect(evalAllErroredCasesLine(suite([caseOf("one", { error: modelError })]))).toBe("- one: errored; the model call failed, so none was judged");
  });

  it("says the run failed when the shared error is not a model provider error", () => {
    const line = evalAllErroredCasesLine(suite(["one", "two"].map((id) => caseOf(id, { error: "spend budget reached" }))));
    expect(line).toBe("- one, two: errored; the run failed, so none was judged");
  });

  it("caps the list at 10 ids, then says how many more", () => {
    const ids = Array.from({ length: 12 }, (_, index) => `c${index + 1}`);
    const line = evalAllErroredCasesLine(suite(ids.map((id) => caseOf(id, { error: modelError }))));
    expect(line).toBe("- c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, … (2 more): errored; the model call failed, so none was judged");
    expect(evalAllErroredCasesLine(suite(ids.filter((_, index) => index < 10).map((id) => caseOf(id, { error: modelError })))))
      .toBe("- c1, c2, c3, c4, c5, c6, c7, c8, c9, c10: errored; the model call failed, so none was judged");
  });

  it("is undefined (r9's per-case lines) for two different errors, a case that ran, a repeated case, or no case", () => {
    expect(evalAllErroredCasesLine(suite([caseOf("one", { error: modelError }), caseOf("two", { error: "spend budget reached" })]))).toBeUndefined();
    expect(evalAllErroredCasesLine(suite([caseOf("one", { error: modelError }), caseOf("two", {})]))).toBeUndefined();
    expect(evalAllErroredCasesLine(suite([caseOf("one", { error: modelError, repeats: { runs: 3, passedRuns: 2, stddevScore: 0.471 } })]))).toBeUndefined();
    expect(evalAllErroredCasesLine(suite([]))).toBeUndefined();
  });
});
