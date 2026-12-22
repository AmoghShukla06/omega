import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { STARTER_RELEASE_SPECS, runStarterReleaseGate } from "./starter-release-gate.mjs";

function makeFakeHarness({
  firstRunOverride,
  deployR2Override,
  healthR2Override,
  secondRunOverride,
} = {}) {
  const calls = [];
  const deploys = new Map();

  const fakeSpec = (spec) => ({
    ...spec,
    async prepare() {
      calls.push({ kind: "prepare", starter: spec.id });
    },
  });

  const runImpl = async (bin, args, opts) => {
    calls.push({ kind: "run", bin, args, cwd: opts?.cwd });
    if (args[0] === "deploy" && args[1] === "teardown") {
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (args[0] === "deploy" && args[1] === "--local-docker") {
      const nameIdx = args.indexOf("--name");
      const deployName = nameIdx >= 0 ? args[nameIdx + 1] : "unknown";
      const isRev2 = args.includes("--env") && args.includes("OMEGA_STARTER_REV=2");
      const prev = deploys.get(deployName) ?? 0;
      const starterId = deployName.split("-gate-")[0];
      if (isRev2 && deployR2Override) {
        const custom = await deployR2Override(starterId, deployName);
        if (custom) return custom;
      }
      const nextRev = prev + 1;
      deploys.set(deployName, nextRev);
      return {
        code: 0,
        stdout: JSON.stringify({
          revision: nextRev,
          ...(prev > 0 ? { previousRevision: prev } : {}),
          url: `http://127.0.0.1:${40000 + nextRev}`,
          tokenFile: `/tmp/${deployName}.token`,
          containerName: `omega-deploy-${deployName}-r${nextRev}`,
        }),
        stderr: "",
      };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const runCheckedImpl = async (bin, args, opts) => {
    calls.push({ kind: "runChecked", bin, args, cwd: opts?.cwd });
    return { code: 0, stdout: "{}", stderr: "" };
  };

  const readFileImpl = async (file) => `token-for-${path.basename(file)}`;

  const fetchImpl = async (url, init = {}) => {
    calls.push({ kind: "fetch", url, method: init.method ?? "GET", body: init.body });
    const parsedUrl = new URL(url);
    const port = Number(parsedUrl.port);
    const rev = port - 40000;

    if (parsedUrl.pathname === "/health") {
      if (rev >= 2 && healthR2Override) {
        const custom = await healthR2Override();
        if (custom) return custom;
      }
      return new Response(
        JSON.stringify({
          status: "ok",
          worker: "ready",
          deployment: { revision: rev },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (parsedUrl.pathname === "/studio/v1/runs") {
      const req = JSON.parse(init.body);
      if (rev === 1 && firstRunOverride) {
        const custom = await firstRunOverride(req);
        if (custom) return custom;
      }
      if (rev >= 2 && secondRunOverride) {
        const custom = await secondRunOverride(req);
        if (custom) return custom;
      }
      const output =
        typeof req.input === "string"
          ? `Echo: ${req.input}`
          : { changeme: `output from call_model for: ${req.input.changeme}` };
      return new Response(
        JSON.stringify({
          id: `run-rev-${rev}`,
          status: "succeeded",
          output,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response("not found", { status: 404 });
  };

  return {
    calls,
    fakeSpecs: STARTER_RELEASE_SPECS.map(fakeSpec),
    runImpl,
    runCheckedImpl,
    readFileImpl,
    fetchImpl,
  };
}

test("starter catalog includes studio-tab1, init-ts, and langgraph-python with valid request expectations", () => {
  assert.deepEqual(
    STARTER_RELEASE_SPECS.map((s) => s.id),
    ["studio-tab1", "init-ts", "langgraph-python"],
  );
  for (const spec of STARTER_RELEASE_SPECS) {
    assert.ok(spec.firstRequest && "input" in spec.firstRequest);
    assert.ok(spec.secondRequest && "input" in spec.secondRequest);
    assert.equal(spec.isExpectedFirstOutput(null), false);
    assert.equal(spec.isExpectedSecondOutput({}), false);
  }
  assert.equal(STARTER_RELEASE_SPECS[0].isExpectedFirstOutput("Echo: Where is order 123?"), true);
  assert.equal(STARTER_RELEASE_SPECS[1].isExpectedFirstOutput("Echo: Hello"), true);
  assert.equal(
    STARTER_RELEASE_SPECS[2].isExpectedFirstOutput({
      changeme: "output from call_model for: hello",
    }),
    true,
  );
});

test("starter release gate succeeds across all 3 starters for rev 1 + documented request + rev 2 + post-cutover request and cleans up", async () => {
  const work = await mkdtemp(path.join(os.tmpdir(), "starter-gate-pass-"));
  try {
    const h = makeFakeHarness();
    const res = await runStarterReleaseGate({
      work,
      omegaBin: "/usr/local/bin/omega",
      specs: h.fakeSpecs,
      runImpl: h.runImpl,
      runCheckedImpl: h.runCheckedImpl,
      fetchImpl: h.fetchImpl,
      readFileImpl: h.readFileImpl,
      healthIntervalMs: 1,
      log: () => {},
    });
    assert.equal(res.starters.length, 3);
    assert.ok(
      res.starters.every(
        (s) => s.ok === true && s.revision1.revision === 1 && s.revision2.revision === 2,
      ),
    );
    const teardowns = h.calls.filter(
      (c) => c.kind === "run" && c.args[0] === "deploy" && c.args[1] === "teardown",
    );
    assert.equal(teardowns.length, 3);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("starter fails release gate even when /health returns 200 OK if first documented request fails with HTTP 500, failed status, waiting status, or wrong output", async () => {
  const badResponses = [
    () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
    () =>
      new Response(JSON.stringify({ id: "r1", status: "failed", error: "provider down" }), {
        status: 200,
      }),
    () => new Response(JSON.stringify({ id: "r1", status: "waiting" }), { status: 200 }),
    () =>
      new Response(JSON.stringify({ id: "r1", status: "succeeded", output: "unrelated answer" }), {
        status: 200,
      }),
  ];

  for (const responder of badResponses) {
    const work = await mkdtemp(path.join(os.tmpdir(), "starter-gate-r1fail-"));
    try {
      const h = makeFakeHarness({ firstRunOverride: async () => responder() });
      await assert.rejects(
        () =>
          runStarterReleaseGate({
            work,
            starterIds: ["studio-tab1"],
            omegaBin: "/usr/local/bin/omega",
            specs: h.fakeSpecs,
            runImpl: h.runImpl,
            runCheckedImpl: h.runCheckedImpl,
            fetchImpl: h.fetchImpl,
            readFileImpl: h.readFileImpl,
            healthIntervalMs: 1,
            log: () => {},
          }),
        /\[studio-tab1\] \(first-request\).*\/health returned 200 OK/,
      );
      const teardowns = h.calls.filter(
        (c) => c.kind === "run" && c.args[0] === "deploy" && c.args[1] === "teardown",
      );
      assert.equal(teardowns.length, 1);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
});

test("starter fails release gate even when rev 1 /health returns 200 OK if second-revision deploy fails, returns stale revision 1, or rev 2 request fails", async () => {
  const scenarios = [
    {
      name: "deploy-r2 non-zero exit",
      opts: { deployR2Override: async () => ({ code: 1, stdout: "", stderr: "cutover failed" }) },
      pattern: /\[init-ts\] \(deploy-r2\)/,
    },
    {
      name: "deploy-r2 reports stale revision 1",
      opts: {
        deployR2Override: async (_id, name) => ({
          code: 0,
          stdout: JSON.stringify({
            revision: 1,
            url: "http://127.0.0.1:40001",
            tokenFile: `/tmp/${name}.token`,
          }),
          stderr: "",
        }),
      },
      pattern: /\[init-ts\] \(deploy-r2\) Expected deployed revision >= 2/,
    },
    {
      name: "health-r2 returns 200 OK with stale revision 1",
      opts: {
        healthR2Override: async () =>
          new Response(
            JSON.stringify({ status: "ok", worker: "ready", deployment: { revision: 1 } }),
            { status: 200 },
          ),
      },
      pattern: /\[init-ts\] \(health-r2\).*stale revision 1/,
    },
    {
      name: "second-request fails despite /health 200 OK on rev 2",
      opts: {
        secondRunOverride: async () =>
          new Response(JSON.stringify({ id: "r2", status: "failed", output: null }), {
            status: 200,
          }),
      },
      pattern: /\[init-ts\] \(second-request\).*\/health returned 200 OK/,
    },
  ];

  for (const scenario of scenarios) {
    const work = await mkdtemp(path.join(os.tmpdir(), "starter-gate-r2fail-"));
    try {
      const h = makeFakeHarness(scenario.opts);
      await assert.rejects(
        () =>
          runStarterReleaseGate({
            work,
            starterIds: ["init-ts"],
            omegaBin: "/usr/local/bin/omega",
            specs: h.fakeSpecs,
            runImpl: h.runImpl,
            runCheckedImpl: h.runCheckedImpl,
            fetchImpl: h.fetchImpl,
            readFileImpl: h.readFileImpl,
            healthTimeoutMs: 5,
            healthIntervalMs: 1,
            log: () => {},
          }),
        scenario.pattern,
        scenario.name,
      );
      const teardowns = h.calls.filter(
        (c) => c.kind === "run" && c.args[0] === "deploy" && c.args[1] === "teardown",
      );
      assert.equal(teardowns.length, 1, `cleanup ran for ${scenario.name}`);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
});
