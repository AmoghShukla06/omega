import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_REPETITION_PROTOCOL,
  TOOL_REPETITION_ARTIFACT_LIMIT,
  TOOL_REPETITION_EXACT_CALL_LIMIT,
  TOOL_REPETITION_EXACT_CALL_STAGNATION_AT,
  TOOL_REPETITION_WINDOW,
  createToolRepetitionTracker,
} from "./tool-repetition.js";
import { OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL } from "./web-research.js";

const ARTIFACT_PATH = ".omega-artifacts/web-fetch/" + "a".repeat(64) + ".json";
const ARTIFACT_SHA = "a".repeat(64);
let callSequence = 0;

function call(name: string, args: unknown = {}) {
  callSequence += 1;
  return { id: `${name}-${callSequence}`, name, arguments: args };
}

function result(name: string, content: unknown = { ok: true }, ok = true) {
  return { id: `${name}-result`, name, ok, content };
}

function savedFetch(path = ARTIFACT_PATH, sha256 = ARTIFACT_SHA) {
  return result("web_fetch", {
    ok: true,
    text: "bounded preview",
    artifact: {
      protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL,
      saved: true,
      complete: true,
      path,
      sha256,
    },
  });
}

function recordSavedFetch(tracker: ReturnType<typeof createToolRepetitionTracker>, path = ARTIFACT_PATH, sha = ARTIFACT_SHA) {
  return tracker.record({
    call: call("web_fetch", { url: "https://data.example.test/records.json" }),
    result: savedFetch(path, sha),
  });
}

function recordCompute(
  tracker: ReturnType<typeof createToolRepetitionTracker>,
  command: string,
  stdout = "aggregate=42\n",
) {
  return tracker.record({
    call: call("shell", { command }),
    result: result("shell", { exitCode: 0, timedOut: false, stdout, stderr: "" }),
  });
}

describe("tool repetition tracker evidence gate", () => {
  it("does not arm on a saved artifact alone or on computation that ran before it", () => {
    const tracker = createToolRepetitionTracker();
    recordCompute(tracker, `python3 aggregate.py ${ARTIFACT_PATH}`);
    expect(tracker.snapshot().evidenceReady).toBe(false);

    const fetchDecision = recordSavedFetch(tracker);
    expect(tracker.snapshot()).toMatchObject({
      protocol: OMEGA_TOOL_REPETITION_PROTOCOL,
      savedArtifactCount: 1,
      computeObserved: false,
      evidenceReady: false,
    });
    expect(fetchDecision.notices).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "post_artifact_compute_convergence", count: 0 }),
    ]));
  });

  it("arms only after successful local computation references the exact saved path and returns output", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);

    recordCompute(tracker, "python3 aggregate.py unrelated.json");
    expect(tracker.snapshot().evidenceReady).toBe(false);
    tracker.record({
      call: call("shell", { command: `python3 aggregate.py ${ARTIFACT_PATH}` }),
      result: result("shell", { exitCode: 1, stdout: "partial", stderr: "failed" }),
    });
    expect(tracker.snapshot().evidenceReady).toBe(false);
    recordCompute(tracker, `python3 aggregate.py ${ARTIFACT_PATH}`, "   ");
    expect(tracker.snapshot().evidenceReady).toBe(false);

    const computeDecision = recordCompute(tracker, `python3 aggregate.py ${ARTIFACT_PATH}`);
    expect(tracker.snapshot().evidenceReady).toBe(true);
    expect(tracker.snapshot().computeObserved).toBe(true);
    expect(computeDecision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "post_artifact_compute_convergence", level: "advisory", count: 0 }),
    ]));
    expect(computeDecision.artifactComputeObserved).toBe(true);
    expect(computeDecision.materialComputeObserved).toBe(true);
    expect(computeDecision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "post_artifact_compute_convergence",
        modelInstruction: expect.stringContaining(
          "verify that every requested item, operand, range, threshold, and source linkage was actually processed",
        ),
      }),
    ]));
    const coverageInstruction = computeDecision.notices.find((notice) => (
      notice.kind === "post_artifact_compute_convergence" && notice.count === 0
    ))?.modelInstruction;
    expect(coverageInstruction).toContain("output count and order");
    expect(coverageInstruction).toContain("transformation invariant for every item");
    expect(coverageInstruction).toContain("not a completeness or verification certificate");
    expect(JSON.stringify(computeDecision)).not.toContain("do not abbreviate or normalize names");
  });

  it("reports material local-file computation before artifact binding without granting convergence", () => {
    const tracker = createToolRepetitionTracker();
    const localFileDecision = recordCompute(
      tracker,
      "python3 analyze.py /attachments/table.csv",
      "rows=12\n",
    );
    expect(localFileDecision).toMatchObject({
      action: "continue",
      materialComputeObserved: true,
      artifactComputeObserved: false,
      postComputeRetrievals: 0,
    });
    expect(localFileDecision.notices).toEqual([]);
    expect(tracker.snapshot()).toMatchObject({ computeObserved: false, evidenceReady: false });

    const directDecision = tracker.record({
      call: call("code_interpreter", { code: "print(sum([1, 2, 3]))" }),
      result: result("code_interpreter", { output: "6\n" }),
    });
    expect(directDecision).toMatchObject({
      materialComputeObserved: true,
      artifactComputeObserved: false,
    });
  });

  it("does not report failed, empty, diagnostic, echo, or setup-only calls as material compute", () => {
    const observations = [
      {
        call: call("shell", { command: "python3 analyze.py input.csv" }),
        result: result("shell", { exitCode: 1, stdout: "partial\n", stderr: "failed" }),
      },
      {
        call: call("shell", { command: "python3 analyze.py input.csv" }),
        result: result("shell", { exitCode: 0, timedOut: true, stdout: "partial\n" }),
      },
      {
        call: call("shell", { command: "python3 analyze.py input.csv" }),
        result: result("shell", { exitCode: 0, stdout: "   ", stderr: "" }),
      },
      {
        call: call("shell", { command: "echo python3 analyze.py input.csv" }),
        result: result("shell", { exitCode: 0, stdout: "python3 analyze.py input.csv\n" }),
      },
      {
        call: call("shell", { command: "python3 --version" }),
        result: result("shell", { exitCode: 0, stdout: "Python 3.x\n" }),
      },
      {
        call: call("shell", { command: "python3 -m pip install package" }),
        result: result("shell", { exitCode: 0, stdout: "installed\n" }),
      },
    ];

    for (const observation of observations) {
      const tracker = createToolRepetitionTracker();
      expect(tracker.record(observation).materialComputeObserved).toBe(false);
    }
  });

  it("requires an actually executed compute command and a real output channel", () => {
    const echoTracker = createToolRepetitionTracker();
    recordSavedFetch(echoTracker);
    recordCompute(echoTracker, `echo python3 aggregate.py ${ARTIFACT_PATH}`, "python3 aggregate.py\n");
    expect(echoTracker.snapshot().evidenceReady).toBe(false);

    const stderrTracker = createToolRepetitionTracker();
    recordSavedFetch(stderrTracker);
    stderrTracker.record({
      call: call("shell", { command: `python3 aggregate.py ${ARTIFACT_PATH}` }),
      result: result("shell", { exitCode: 0, stdout: "", stderr: "diagnostic only" }),
    });
    expect(stderrTracker.snapshot().evidenceReady).toBe(false);

    const structuredTracker = createToolRepetitionTracker();
    recordSavedFetch(structuredTracker);
    structuredTracker.record({
      call: call("terminal_exec", { command: "echo", args: ["python3", ARTIFACT_PATH] }),
      result: result("terminal_exec", { exitCode: 0, stdout: ARTIFACT_PATH, stderr: "" }),
    });
    expect(structuredTracker.snapshot().evidenceReady).toBe(false);

  });

  it("recognizes an inline interpreter heredoc over the exact saved artifact", () => {
    const directTracker = createToolRepetitionTracker();
    recordSavedFetch(directTracker);
    const directDecision = recordCompute(
      directTracker,
      `python3 - <<'PY'\nprint('metadata', open('${ARTIFACT_PATH}').read(20))\nPY`,
      "metadata page=1\n",
    );
    expect(directTracker.snapshot().evidenceReady).toBe(true);
    expect(directDecision.artifactComputeObserved).toBe(true);

    const structuredTracker = createToolRepetitionTracker();
    recordSavedFetch(structuredTracker);
    const structuredDecision = structuredTracker.record({
      call: call("terminal_exec", {
        command: "/bin/sh",
        args: [
          "-lc",
          "python3 - \"$1\" <<'PY'\nimport sys\nprint(open(sys.argv[1]).read(20))\nPY",
          "omega-inline-compute",
          ARTIFACT_PATH,
        ],
      }),
      result: result("terminal_exec", {
        exitCode: 0,
        timedOut: false,
        stdout: "metadata page=1\n",
        stderr: "",
      }),
    });
    expect(structuredTracker.snapshot().evidenceReady).toBe(true);
    expect(structuredDecision.artifactComputeObserved).toBe(true);

    const laneTracker = createToolRepetitionTracker();
    recordSavedFetch(laneTracker);
    const laneDecision = recordCompute(
      laneTracker,
      [
        "set -euo pipefail",
        "mkdir -p evidence",
        `cp ${ARTIFACT_PATH} evidence/source.json`,
        "python3 - <<'PY'",
        "from pathlib import Path",
        "print('metadata', Path('evidence/source.json').read_text()[:20])",
        "PY",
      ].join("\n"),
      "metadata page=1\n",
    );
    expect(laneTracker.snapshot().evidenceReady).toBe(true);
    expect(laneDecision.artifactComputeObserved).toBe(true);
  });

  it("does not execute interpreter-looking text inside another command's heredoc", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    const decision = recordCompute(
      tracker,
      [
        "cat <<'OUTER'",
        "python3 - <<'PY'",
        `print(open('${ARTIFACT_PATH}').read(20))`,
        "PY",
        "OUTER",
      ].join("\n"),
      `python3 - <<'PY'\nprint(open('${ARTIFACT_PATH}').read(20))\nPY\n`,
    );
    expect(tracker.snapshot().evidenceReady).toBe(false);
    expect(decision.artifactComputeObserved).toBe(false);
  });

  it("fails closed when an outer heredoc delimiter cannot be parsed literally", () => {
    for (const [opening, closing] of [
      ["cat <<'PY-CODE'", "PY-CODE"],
      ["cat <<\\EOF", "EOF"],
      ["cat <<123", "123"],
      ["cat <<''", ""],
      ["cat <<'EO'F", "EOF"],
      ["cat <<PY-CODE", "PY-CODE"],
      ["cat <<'PY'CODE", "PYCODE"],
      ["cat <<EOF#TAIL", "EOF#TAIL"],
    ] as const) {
      const tracker = createToolRepetitionTracker();
      recordSavedFetch(tracker);
      const decision = recordCompute(
        tracker,
        [
          opening,
          "python3 - <<'INNER'",
          `print(open('${ARTIFACT_PATH}').read(20))`,
          "INNER",
          closing,
        ].join("\n"),
        "static heredoc output\n",
      );
      expect(tracker.snapshot().evidenceReady).toBe(false);
      expect(decision.artifactComputeObserved).toBe(false);
    }
  });

  it("does not treat ignored heredoc stdin as material interpreter computation", () => {
    for (const command of [
      `python3 --version <<'PY'\n${ARTIFACT_PATH}\nPY`,
      `python3 -c 'print(1)' - <<'PY'\n${ARTIFACT_PATH}\nPY`,
      `python3 - 3<<'PY'\n${ARTIFACT_PATH}\nPY`,
    ]) {
      const tracker = createToolRepetitionTracker();
      recordSavedFetch(tracker);
      const decision = recordCompute(tracker, command, "static interpreter output\n");
      expect(tracker.snapshot().evidenceReady).toBe(false);
      expect(decision.artifactComputeObserved).toBe(false);
    }
  });

  it("does not arm inline computation from a comment or conditional command branch", () => {
    for (const command of [
      `echo ok # ; python3 - <<'PY'\n# ${ARTIFACT_PATH}\n# PY`,
      `echo ok || python3 - <<'PY'\nprint(open('${ARTIFACT_PATH}').read(20))\nPY`,
    ]) {
      const tracker = createToolRepetitionTracker();
      recordSavedFetch(tracker);
      const decision = recordCompute(tracker, command, "ok\n");
      expect(tracker.snapshot().evidenceReady).toBe(false);
      expect(decision.artifactComputeObserved).toBe(false);
    }
  });

  it("rejects inline interpreters whose stdin is overridden by another redirection", () => {
    for (const command of [
      `python3 - <<'IGNORED' <<'RUN'\n${ARTIFACT_PATH}\nIGNORED\nprint('ok')\nRUN`,
      `python3 - <${ARTIFACT_PATH} <<'PY'\nprint('ok')\nPY`,
      `python3 - <<'PY' </dev/null\n${ARTIFACT_PATH}\nPY`,
      `python3 - 00<<'IGNORED' <<'RUN'\n${ARTIFACT_PATH}\nIGNORED\nprint('ok')\nRUN`,
      `python3 - 3<<'IGNORED' <<'RUN'\n${ARTIFACT_PATH}\nIGNORED\nprint('ok')\nRUN`,
      `python3 - foo<${ARTIFACT_PATH} <<'PY'\nprint('ok')\nPY`,
      `python3 - <<'PY' >result.txt\n${ARTIFACT_PATH}\nPY`,
    ]) {
      const tracker = createToolRepetitionTracker();
      recordSavedFetch(tracker);
      const decision = recordCompute(tracker, command, "ok\n");
      expect(tracker.snapshot().evidenceReady).toBe(false);
      expect(decision.artifactComputeObserved).toBe(false);
    }
  });

  it("requires path or alias provenance for inline heredoc computation", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    const shaDelimiter = "a".repeat(64);
    const decision = recordCompute(
      tracker,
      `python3 - <<${shaDelimiter}\nprint('unrelated output')\n${shaDelimiter}`,
      "unrelated output\n",
    );
    expect(tracker.snapshot().evidenceReady).toBe(false);
    expect(decision.artifactComputeObserved).toBe(false);
  });

  it("accepts exact SHA and artifact-directory references through structured terminal conventions", () => {
    const shaTracker = createToolRepetitionTracker();
    recordSavedFetch(shaTracker);
    shaTracker.record({
      call: call("terminal_exec", { command: "jq", args: [".records | length", ARTIFACT_SHA] }),
      result: result("terminal_exec", { exitCode: 0, stdout: "12\n", stderr: "" }),
    });
    expect(shaTracker.snapshot().evidenceReady).toBe(true);

    const directoryTracker = createToolRepetitionTracker();
    recordSavedFetch(directoryTracker);
    directoryTracker.record({
      call: call("python", { code: "analyze('.omega-artifacts/web-fetch')" }),
      result: result("python", { output: { mean: 12.5 } }),
    });
    expect(directoryTracker.snapshot().evidenceReady).toBe(true);
  });

  it("recognizes a saved artifact copied and analyzed in one successful shell command", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);

    recordCompute(
      tracker,
      `mkdir -p research && cp ${ARTIFACT_PATH} research/data.json && python3 analyze.py research/data.json`,
      "qualifying rows=4\n",
    );

    expect(tracker.snapshot()).toMatchObject({ evidenceReady: true, postComputeRetrievals: 0 });
  });

  it("preserves provenance across a successful literal copy and a later compute call", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);

    tracker.record({
      call: call("shell", { command: `mkdir -p research && cp -- ${ARTIFACT_PATH} research/data.json` }),
      result: result("shell", { exitCode: 0, timedOut: false, stdout: "", stderr: "" }),
    });
    expect(tracker.snapshot().evidenceReady).toBe(false);

    recordCompute(tracker, "python3 analyze.py research/data.json", "qualifying rows=4\n");
    expect(tracker.snapshot()).toMatchObject({ evidenceReady: true, postComputeRetrievals: 0 });
  });

  it("keeps exact identities distinct when several artifacts share one directory", () => {
    const tracker = createToolRepetitionTracker();
    const secondSha = "b".repeat(64);
    const secondPath = `.omega-artifacts/web-fetch/${secondSha}.json`;
    recordSavedFetch(tracker);
    recordSavedFetch(tracker, secondPath, secondSha);

    tracker.record({
      call: call("shell", { command: `cp ${ARTIFACT_PATH} research/first.json` }),
      result: result("shell", { exitCode: 0, stdout: "", stderr: "" }),
    });
    recordCompute(tracker, "python3 analyze.py research/first.json", "first=1\n");
    for (let index = 0; index < 3; index += 1) {
      tracker.record({ call: call("web_search", { query: `check ${index}` }), result: result("web_search") });
    }
    expect(tracker.snapshot().postComputeRetrievals).toBe(3);

    recordCompute(tracker, `python3 analyze.py ${secondPath}`, "second=2\n");
    expect(tracker.snapshot()).toMatchObject({ evidenceReady: true, postComputeRetrievals: 0 });
  });

  it("carries artifact provenance through a successfully written script before executing it", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    tracker.record({
      call: call("shell", {
        command: [
          `cp ${ARTIFACT_PATH} research/data.json`,
          "cat > research/analyze.py <<'PY'",
          "import json",
          "rows = json.load(open('research/data.json'))",
          "print('COUNT', len(rows))",
          "PY",
        ].join("\n"),
      }),
      result: result("shell", { exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(tracker.snapshot().evidenceReady).toBe(false);

    recordCompute(tracker, "python3 research/analyze.py", "COUNT 42\n");
    expect(tracker.snapshot()).toMatchObject({ evidenceReady: true, postComputeRetrievals: 0 });
  });

  it("does not trust failed, ambiguous, or expanded copy aliases", () => {
    for (const command of [
      `cp ${ARTIFACT_PATH} research/failed.json`,
      `cp ${ARTIFACT_PATH} ${ARTIFACT_PATH} research/many.json`,
      `cp ${ARTIFACT_PATH} $OUTPUT_PATH`,
      `cp "$(echo ${ARTIFACT_PATH})" research/expanded-source.json`,
      `echo cp ${ARTIFACT_PATH} research/quoted.json`,
    ]) {
      const tracker = createToolRepetitionTracker();
      recordSavedFetch(tracker);
      tracker.record({
        call: call("shell", { command }),
        result: result("shell", { exitCode: command.includes("failed.json") ? 1 : 0, stdout: "", stderr: "" }),
      });
      const destination = command.includes("many.json")
        ? "research/many.json"
        : command.includes("expanded-source.json")
          ? "research/expanded-source.json"
        : command.includes("quoted.json")
          ? "research/quoted.json"
          : command.includes("$OUTPUT_PATH")
            ? "research/expanded.json"
            : "research/failed.json";
      recordCompute(tracker, `python3 analyze.py ${destination}`);
      expect(tracker.snapshot().evidenceReady).toBe(false);
    }
  });

  it("ignores incomplete, unsaved, failed, and identity-less fetch receipts", () => {
    for (const artifact of [
      { protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL, saved: false, complete: true, path: ARTIFACT_PATH, sha256: ARTIFACT_SHA },
      { protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL, saved: true, complete: false, path: ARTIFACT_PATH, sha256: ARTIFACT_SHA },
      { protocol: OMEGA_WEB_FETCH_ARTIFACT_PROTOCOL, saved: true, complete: true },
      { protocol: "another-protocol", saved: true, complete: true, path: ARTIFACT_PATH, sha256: ARTIFACT_SHA },
    ]) {
      const tracker = createToolRepetitionTracker();
      tracker.record({ call: call("web_fetch"), result: result("web_fetch", { artifact }) });
      recordCompute(tracker, `jq . ${ARTIFACT_PATH}`);
      expect(tracker.snapshot()).toMatchObject({ savedArtifactCount: 0, evidenceReady: false });
    }

    const failed = createToolRepetitionTracker();
    failed.record({ call: call("web_fetch"), result: { ...savedFetch(), ok: false } });
    recordCompute(failed, `jq . ${ARTIFACT_PATH}`);
    expect(failed.snapshot().evidenceReady).toBe(false);
  });

  it("requests synthesis immediately, advises after 3 and 5 retrievals, then finalizes at 8", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    const computeDecision = recordCompute(tracker, `python3 aggregate.py ${ARTIFACT_PATH}`);
    expect(computeDecision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "post_artifact_compute_convergence", level: "advisory", count: 0 }),
    ]));

    const names = [
      "web_search", "browser_open", "file_read", "tool_search",
      "omega_expand", "web_fetch", "browser_snapshot", "file_list",
    ];
    const decisions = names.map((name, index) => tracker.record({
      call: call(name, name.startsWith("browser_") ? { url: `https://verify${index}.example.test/` } : { query: `check ${index}` }),
      result: result(name, { text: `observation ${index}` }),
    }));

    expect(decisions[0]?.action).toBe("continue");
    expect(decisions[2]?.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "post_artifact_compute_convergence",
        level: "advisory",
        count: 3,
        modelInstruction: expect.stringContaining(
          "verify that every requested item, operand, range, threshold, and source linkage was actually processed",
        ),
      }),
    ]));
    expect(decisions[4]?.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "post_artifact_compute_convergence",
        level: "advisory",
        count: 5,
        modelInstruction: expect.stringContaining(
          "verify that every requested item, operand, range, threshold, and source linkage was actually processed",
        ),
      }),
    ]));
    expect(decisions[7]).toMatchObject({
      action: "finalize",
      reason: "post_artifact_compute_retrieval_convergence",
      finalizationBasis: "retrieval_deadline",
      postComputeRetrievals: 8,
    });
    expect(decisions[7]?.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "post_artifact_compute_convergence",
        level: "finalize",
        count: 8,
        modelInstruction: expect.stringContaining("best answer now in the exact requested format"),
      }),
    ]));
    expect(decisions[7]?.notices.filter(
      (notice) => notice.kind === "post_artifact_compute_convergence" && notice.level === "finalize",
    )).toHaveLength(1);
    expect(decisions[7]?.notices[0]?.modelInstruction).toContain("unresolved uncertainty");
    expect(decisions[7]?.notices[0]?.modelInstruction).toContain("does not certify");

    const repeatedFinalization = tracker.record({
      call: call("web_search", { query: "one more check" }),
      result: result("web_search", { text: "same evidence" }),
    });
    expect(repeatedFinalization.action).toBe("finalize");
    expect(repeatedFinalization.artifactComputeObserved).toBe(false);
    expect(repeatedFinalization.notices).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "post_artifact_compute_convergence", level: "finalize" }),
    ]));
  });

  it("never finalizes from retrieval repetition without artifact-backed computation", () => {
    const tracker = createToolRepetitionTracker();
    for (let index = 0; index < 40; index += 1) {
      const name = index % 2 === 0 ? "web_search" : "browser_snapshot";
      const decision = tracker.record({ call: call(name, { query: "same secret query" }), result: result(name) });
      expect(decision.action).toBe("continue");
    }
    expect(tracker.snapshot()).toMatchObject({ evidenceReady: false, postComputeRetrievals: 0 });
  });

  it("keeps the outer-turn evidence milestone while unrelated calls interleave with retrieval", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    recordCompute(tracker, `python3 aggregate.py ${ARTIFACT_PATH}`);

    let finalDecision;
    for (let index = 0; index < 8; index += 1) {
      tracker.record({ call: call("unrelated_tool", { index }), result: result("unrelated_tool") });
      finalDecision = tracker.record({
        call: call(index % 2 === 0 ? "web_search" : "file_read", { query: `verification ${index}` }),
        result: result(index % 2 === 0 ? "web_search" : "file_read", { text: `result ${index}` }),
      });
    }

    expect(finalDecision).toMatchObject({
      action: "finalize",
      postComputeRetrievals: 8,
      rollingCallCount: TOOL_REPETITION_WINDOW,
    });
  });

  it("resets the post-compute count only for successful computation over newly saved evidence", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    recordCompute(tracker, `jq . ${ARTIFACT_PATH}`);
    for (let index = 0; index < 3; index += 1) {
      tracker.record({ call: call("web_search", { query: `q${index}` }), result: result("web_search") });
    }
    expect(tracker.snapshot().postComputeRetrievals).toBe(3);

    // Repeating computation over already-consumed evidence is not new progress.
    recordCompute(tracker, `jq . ${ARTIFACT_PATH}`, "aggregate=43");
    expect(tracker.snapshot().postComputeRetrievals).toBe(3);

    const newSha = "b".repeat(64);
    const newPath = `.omega-artifacts/web-fetch/${newSha}.json`;
    recordSavedFetch(tracker, newPath, newSha);
    expect(tracker.snapshot().postComputeRetrievals).toBe(4); // the fetch itself is retrieval
    recordCompute(tracker, "python3 aggregate.py .omega-artifacts/web-fetch", "aggregate=44");
    expect(tracker.snapshot()).toMatchObject({ evidenceReady: true, postComputeRetrievals: 0 });
  });
});

describe("long-range exact-call stagnation", () => {
  it("advises on a third unchanged full call after it leaves the rolling resource window", () => {
    const tracker = createToolRepetitionTracker();
    const privateQuery = "private exact-call marker";
    const first = tracker.record({
      call: call("web_search", { query: privateQuery, count: 10 }),
      result: { id: "search-result-1", name: "web_search", metadata: { attempt: 1 } },
    });
    expect(first.notices).toEqual([]);

    for (let index = 0; index < TOOL_REPETITION_WINDOW + 2; index += 1) {
      tracker.record({
        call: call("unrelated_tool", { index, phase: 1 }),
        result: result("unrelated_tool", { value: index }),
      });
    }
    const second = tracker.record({
      call: call("web_search", { count: 10, query: privateQuery }),
      result: { id: "search-result-2", name: "web_search", metadata: { attempt: 2 } },
    });
    expect(second.notices.filter((notice) => notice.kind === "same_call_stagnation"))
      .toHaveLength(0);

    for (let index = 0; index < TOOL_REPETITION_WINDOW + 2; index += 1) {
      tracker.record({
        call: call("unrelated_tool", { index, phase: 2 }),
        result: result("unrelated_tool", { value: index }),
      });
    }
    const third = tracker.record({
      call: call("web_search", { query: privateQuery, count: 10 }),
      result: { id: "search-result-3", name: "web_search", metadata: { attempt: 3 } },
    });
    const notice = third.notices.find((item) => item.kind === "same_call_stagnation");

    expect(third.rollingCallCount).toBe(TOOL_REPETITION_WINDOW);
    expect(notice).toMatchObject({
      level: "advisory",
      count: TOOL_REPETITION_EXACT_CALL_STAGNATION_AT,
      threshold: TOOL_REPETITION_EXACT_CALL_STAGNATION_AT,
    });
    expect(notice?.signatureHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(notice?.modelInstruction).toContain("without an observable result change");
    expect(notice?.modelInstruction).toContain("Finalize from the evidence already collected");
    expect(notice?.modelInstruction).toContain("change strategy");
    expect(JSON.stringify(third)).not.toContain(privateQuery);
    expect(JSON.stringify(third)).not.toContain("search-result-3");
  });

  it("keeps distinct query and pagination arguments as distinct full calls", () => {
    const tracker = createToolRepetitionTracker();
    const decisions = [
      tracker.record({
        call: call("web_search", { query: "first subject", count: 10 }),
        result: result("web_search", { ok: true, results: [] }),
      }),
      tracker.record({
        call: call("web_search", { query: "second subject", count: 10 }),
        result: result("web_search", { ok: true, results: [] }),
      }),
      tracker.record({
        call: call("web_search", { query: "second subject", count: 20 }),
        result: result("web_search", { ok: true, results: [] }),
      }),
      tracker.record({
        call: call("web_fetch", { url: "https://example.test/items?category=books&page=1" }),
        result: result("web_fetch", { ok: true, text: "same page payload" }),
      }),
      tracker.record({
        call: call("web_fetch", { url: "https://example.test/items?category=books&page=2" }),
        result: result("web_fetch", { ok: true, text: "same page payload" }),
      }),
      tracker.record({
        call: call("web_fetch", { url: "https://example.test/items?category=books&cursor=next" }),
        result: result("web_fetch", { ok: true, text: "same page payload" }),
      }),
    ];

    expect(decisions.flatMap((decision) => decision.notices)
      .filter((notice) => notice.kind === "same_call_stagnation")).toHaveLength(0);
  });

  it("resets unchanged polling progress when an observable result changes", () => {
    const tracker = createToolRepetitionTracker();
    const observe = (id: string, state: string) => tracker.record({
      call: call("poll_status", { job: "stable-job" }),
      result: { id, name: "poll_status", ok: true, content: { state } },
    });

    for (const [id, state] of [["r1", "queued"], ["r2", "running"], ["r3", "complete"]] as const) {
      expect(observe(id, state).notices.filter((notice) => notice.kind === "same_call_stagnation"))
        .toHaveLength(0);
    }
    expect(observe("r4", "complete").notices
      .filter((notice) => notice.kind === "same_call_stagnation")).toHaveLength(0);
    const stableThird = observe("r5", "complete");
    expect(stableThird.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "same_call_stagnation",
        count: TOOL_REPETITION_EXACT_CALL_STAGNATION_AT,
      }),
    ]));
    expect(observe("r6", "complete").notices
      .filter((notice) => notice.kind === "same_call_stagnation")).toHaveLength(0);
  });

  it("ignores per-call timing when deciding a result is unchanged", () => {
    const tracker = createToolRepetitionTracker();
    const kinds: string[] = [];
    for (let index = 0; index < TOOL_REPETITION_EXACT_CALL_STAGNATION_AT; index += 1) {
      const decision = tracker.record({
        call: call("browser_click", { ref: "e12" }),
        result: result("browser_click", {
          ok: true,
          snapshot: "same page",
          timing: { durationMs: 40 + index, slowestPhaseMs: 30 + index, phases: [{ name: "click", durationMs: 30 + index }] },
        }),
      });
      kinds.push(...decision.notices.map((notice) => notice.kind));
    }
    expect(kinds).toContain("same_call_stagnation");
  });

  it("bounds exact-call history and restarts counting after LRU eviction", () => {
    const tracker = createToolRepetitionTracker();
    const target = () => tracker.record({
      call: call("status_read", { resource: "target" }),
      result: result("status_read", { state: "stable" }),
    });
    target();
    for (let index = 0; index < TOOL_REPETITION_EXACT_CALL_LIMIT; index += 1) {
      tracker.record({
        call: call("unique_tool", { index }),
        result: result("unique_tool", { index }),
      });
    }

    expect(target().notices.filter((notice) => notice.kind === "same_call_stagnation"))
      .toHaveLength(0);
    expect(target().notices.filter((notice) => notice.kind === "same_call_stagnation"))
      .toHaveLength(0);
    expect(target().notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "same_call_stagnation", count: 3 }),
    ]));
  });

  it("clears exact-call history when the outer turn changes", () => {
    const tracker = createToolRepetitionTracker();
    const observation = (outerTurnId: string) => ({
      call: call("file_read", { path: "stable.txt" }),
      result: result("file_read", { text: "stable" }),
      outerTurnId,
    });
    tracker.record(observation("turn-1"));
    tracker.record(observation("turn-1"));

    expect(tracker.record(observation("turn-2")).notices
      .filter((notice) => notice.kind === "same_call_stagnation")).toHaveLength(0);
  });
});

describe("cross-tool resource repetition", () => {
  it("recognizes one canonical URL across alternating tools and emits only hashed identities", () => {
    const tracker = createToolRepetitionTracker();
    const secret = "customer-token=do-not-leak";
    const variants = [
      ["web_fetch", { url: `https://EXAMPLE.test/report?${secret}#first` }],
      ["browser_open", { href: `https://example.test/report?${secret}#second` }],
      ["fetch_url", { uri: `https://example.test/report?${secret}` }],
    ] as const;

    let decision;
    for (const [name, args] of variants) {
      decision = tracker.record({ call: call(name, args), result: result(name, { text: "seen" }) });
    }
    const notice = decision?.notices.find((item) => item.kind === "cross_tool_resource_repetition");
    expect(notice).toMatchObject({ level: "advisory", count: 3 });
    expect(notice?.signatureHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify({ decision, snapshot: tracker.snapshot() })).not.toContain(secret);
    expect(JSON.stringify(decision)).not.toContain("example.test");
  });

  it("lets URL-less browser inspections inherit the last successful browser resource", () => {
    const tracker = createToolRepetitionTracker();
    tracker.record({ call: call("browser_open", { url: "https://example.test/a" }), result: result("browser_open") });
    tracker.record({ call: call("browser_snapshot"), result: result("browser_snapshot") });
    const decision = tracker.record({ call: call("browser_click"), result: result("browser_click") });
    expect(decision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "cross_tool_resource_repetition", count: 3 }),
    ]));
  });

  it("does not call a same-tool repetition cross-tool", () => {
    const tracker = createToolRepetitionTracker();
    for (let index = 0; index < 5; index += 1) {
      const decision = tracker.record({
        call: call("web_fetch", { url: "https://example.test/a" }),
        result: result("web_fetch"),
      });
      expect(decision.notices.filter((item) => item.kind === "cross_tool_resource_repetition")).toHaveLength(0);
    }
  });

  it("canonicalizes pagination values across tools while keeping other query values distinct", () => {
    const paginated = createToolRepetitionTracker();
    paginated.record({
      call: call("web_fetch", { url: "https://api.example.test/items?category=books&page=1&per_page=25" }),
      result: result("web_fetch"),
    });
    paginated.record({
      call: call("browser_open", { url: "https://api.example.test/items?per_page=100&page=2&category=books" }),
      result: result("browser_open"),
    });
    const paginationDecision = paginated.record({
      call: call("fetch_url", { url: "https://api.example.test/items?category=books&page=9&per_page=50" }),
      result: result("fetch_url"),
    });
    expect(paginationDecision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "cross_tool_resource_repetition", count: 3 }),
    ]));

    const distinct = createToolRepetitionTracker();
    for (const [name, category] of [["web_fetch", "books"], ["browser_open", "music"], ["fetch_url", "games"]] as const) {
      const decision = distinct.record({
        call: call(name, { url: `https://api.example.test/items?page=1&category=${category}` }),
        result: result(name),
      });
      expect(decision.notices.filter((item) => item.kind === "cross_tool_resource_repetition")).toHaveLength(0);
    }
  });

  it("normalizes equivalent URL, path, and query argument-key families before hashing", () => {
    const paths = createToolRepetitionTracker();
    let pathDecision;
    for (const [name, args] of [
      ["file_read", { path: "research/evidence.json" }],
      ["read_file", { file: "research/evidence.json" }],
      ["file_list", { file_path: "research/evidence.json" }],
    ] as const) {
      pathDecision = paths.record({ call: call(name, args), result: result(name) });
    }
    expect(pathDecision?.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "cross_tool_resource_repetition", count: 3 }),
    ]));

    const queries = createToolRepetitionTracker();
    queries.record({ call: call("web_search", { q: "annual savings" }), result: result("web_search") });
    queries.record({ call: call("tool_search", { query: "annual savings" }), result: result("tool_search") });
    const queryDecision = queries.record({
      call: call("browser_search", { q: "annual savings" }),
      result: result("browser_search"),
    });
    expect(queryDecision.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "cross_tool_resource_repetition", count: 3 }),
    ]));
  });
});

describe("search candidate convergence", () => {
  it("advises when a successful reformulation adds no new candidate URLs", () => {
    const tracker = createToolRepetitionTracker();
    const privateQuery = "confidential entity exact lookup";
    const first = tracker.record({
      call: call("web_search", { query: privateQuery }),
      result: result("web_search", {
        ok: true,
        results: [
          { title: "one", url: "https://alpha.example.test/report#first", snippet: "candidate" },
          { title: "two", url: "https://beta.example.test/item", snippet: "candidate" },
        ],
      }),
    });
    expect(first.notices).toEqual([]);

    const repeated = tracker.record({
      call: call("web_search", { query: `${privateQuery} official` }),
      result: result("web_search", {
        ok: true,
        results: [
          { title: "two again", url: "https://beta.example.test/item", snippet: "candidate" },
          { title: "one again", url: "https://alpha.example.test/report#second", snippet: "candidate" },
        ],
      }),
    });
    const notice = repeated.notices.find((item) => item.kind === "search_candidate_stagnation");
    expect(notice).toMatchObject({ level: "advisory", count: 2 });
    expect(notice?.modelInstruction).toContain("only candidate URLs already seen");
    expect(notice?.signatureHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(tracker.snapshot()).toMatchObject({
      searchCandidatesSeen: 2,
      searchCandidatesRead: 0,
      searchesSinceCandidateRead: 2,
    });
    expect(JSON.stringify({ repeated, snapshot: tracker.snapshot() })).not.toContain(privateQuery);
    expect(JSON.stringify(repeated)).not.toContain("example.test");
  });

  it("asks the model to exploit candidates after three candidate-bearing searches without a read", () => {
    const tracker = createToolRepetitionTracker();
    let decision;
    for (let index = 0; index < 3; index += 1) {
      decision = tracker.record({
        call: call("web_search", { query: `independent evidence need ${index}` }),
        result: result("web_search", {
          ok: true,
          results: [{
            title: `candidate ${index}`,
            url: `https://source-${index}.example.test/page`,
            snippet: "candidate",
          }],
        }),
      });
    }
    expect(decision?.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "search_candidate_backlog", level: "advisory", count: 3 }),
    ]));

    tracker.record({
      call: call("web_fetch", { url: "https://unrelated.example.test/page" }),
      result: result("web_fetch", { ok: true, text: "unrelated evidence" }),
    });
    expect(tracker.snapshot().searchesSinceCandidateRead).toBe(3);

    tracker.record({
      call: call("browser_open", { url: "https://source-0.example.test/page" }),
      result: result("browser_open", {
        url: "https://source-0.example.test/page",
        challengeNotice: {
          protocol: "omega-browser-challenge-notice/v1",
          status: "anti-bot-challenge",
          vendor: "unknown",
        },
      }),
    });
    expect(tracker.snapshot()).toMatchObject({
      searchCandidatesRead: 0,
      searchesSinceCandidateRead: 3,
    });

    tracker.record({
      call: call("web_fetch", { url: "https://source-0.example.test/page" }),
      result: result("web_fetch", { ok: true, text: "opened evidence" }),
    });
    expect(tracker.snapshot()).toMatchObject({
      searchCandidatesSeen: 3,
      searchCandidatesRead: 1,
      searchesSinceCandidateRead: 0,
    });

    for (let index = 3; index < 5; index += 1) {
      const afterRead = tracker.record({
        call: call("web_search", { query: `later independent evidence need ${index}` }),
        result: result("web_search", {
          ok: true,
          results: [{
            title: `candidate ${index}`,
            url: `https://source-${index}.example.test/page`,
            snippet: "candidate",
          }],
        }),
      });
      expect(afterRead.notices.some((item) => item.kind === "search_candidate_backlog")).toBe(false);
    }
  });

  it("ignores failed searches and advises after two successful searches have no usable URLs", () => {
    const tracker = createToolRepetitionTracker();
    const observations = [
      {
        call: call("web_search", { query: "failed" }),
        result: result("web_search", { ok: false, error: "offline" }),
      },
      {
        call: call("web_search", { query: "empty" }),
        result: result("web_search", { ok: true, results: [] }),
      },
      {
        call: call("web_search", { query: "malformed" }),
        result: result("web_search", { ok: true, results: [{ url: "not a URL" }, null] }),
      },
    ];
    expect(tracker.record(observations[0]!).notices).toEqual([]);
    expect(tracker.record(observations[1]!).notices).toEqual([]);
    const secondEmpty = tracker.record(observations[2]!);
    expect(secondEmpty.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "search_candidate_stagnation",
        count: 2,
        threshold: 2,
        modelInstruction: expect.stringContaining("no usable candidate URLs"),
      }),
    ]));
    expect(tracker.snapshot()).toMatchObject({
      searchCandidatesSeen: 0,
      searchCandidatesRead: 0,
      searchesSinceCandidateRead: 0,
      consecutiveEmptySearches: 2,
    });
  });
});

describe("bounds and malformed adapter data", () => {
  it("ignores oversized candidate URLs in direct object payloads before parsing them", () => {
    const tracker = createToolRepetitionTracker();
    const privateMarker = "oversized-object-private-text";
    const oversizedUrl = `https://oversized.example.test/${privateMarker}${"x".repeat(20_000)}`;

    const searchDecision = tracker.record({
      call: call("web_search", { query: "oversized object payload" }),
      result: result("web_search", {
        ok: true,
        results: [{ url: oversizedUrl }],
      }),
    });
    const readDecision = tracker.record({
      call: call("web_fetch", { url: oversizedUrl }),
      result: result("web_fetch", { ok: true, text: "opened" }),
    });

    expect(tracker.snapshot()).toMatchObject({
      searchCandidatesSeen: 0,
      searchCandidatesRead: 0,
    });
    expect(JSON.stringify({ searchDecision, readDecision })).not.toContain(privateMarker);
  });

  it("ignores oversized stringified adapter records before parsing them", () => {
    const tracker = createToolRepetitionTracker();
    const privateMarker = "oversized-adapter-private-text";
    const oversizedContent = JSON.stringify({
      results: [{ url: "https://oversized.example.test/candidate" }],
      padding: privateMarker + "x".repeat(300_000),
    });
    let decision: ReturnType<typeof tracker.record> | undefined;

    expect(() => {
      decision = tracker.record({
        call: call("web_search", { query: "oversized adapter payload" }),
        result: result("web_search", oversizedContent),
      });
    }).not.toThrow();
    expect(tracker.snapshot().searchCandidatesSeen).toBe(0);
    expect(JSON.stringify(decision)).not.toContain(privateMarker);
  });

  it("keeps only a rolling 16 resource calls while retaining bounded outer-turn evidence", () => {
    const tracker = createToolRepetitionTracker();
    recordSavedFetch(tracker);
    recordCompute(tracker, `node analyze.js ${ARTIFACT_PATH}`);
    for (let index = 0; index < TOOL_REPETITION_WINDOW + 2; index += 1) {
      tracker.record({ call: call("unrelated_tool", { value: index }), result: result("unrelated_tool") });
    }
    expect(tracker.snapshot()).toMatchObject({
      rollingCallCount: TOOL_REPETITION_WINDOW,
      savedArtifactCount: 1,
      evidenceReady: true,
      postComputeRetrievals: 0,
    });
  });

  it("retains the live 27-artifact case and caps outer-turn artifact identities at 256", () => {
    const tracker = createToolRepetitionTracker();
    for (let index = 0; index < TOOL_REPETITION_ARTIFACT_LIMIT + 12; index += 1) {
      const sha = index.toString(16).padStart(64, "0");
      const path = `.omega-artifacts/web-fetch/${sha}.json`;
      recordSavedFetch(tracker, path, sha);
      if (index === 26) expect(tracker.snapshot().savedArtifactCount).toBe(27);
    }
    expect(tracker.snapshot().savedArtifactCount).toBe(TOOL_REPETITION_ARTIFACT_LIMIT);
    expect(tracker.snapshot().rollingCallCount).toBe(TOOL_REPETITION_WINDOW);
  });

  it("resets automatically when the outer-turn id changes", () => {
    const tracker = createToolRepetitionTracker();
    tracker.record({ call: call("web_fetch"), result: savedFetch(), outerTurnId: "turn-1" });
    tracker.record({
      call: call("shell", { command: `awk '{print}' ${ARTIFACT_PATH}` }),
      result: result("shell", { exitCode: 0, stdout: "row", stderr: "" }),
      outerTurnId: "turn-1",
    });
    expect(tracker.snapshot().evidenceReady).toBe(true);

    tracker.record({ call: call("web_search", { query: "new" }), result: result("web_search"), outerTurnId: "turn-2" });
    expect(tracker.snapshot()).toMatchObject({
      rollingCallCount: 1,
      savedArtifactCount: 0,
      evidenceReady: false,
      postComputeRetrievals: 0,
    });
  });

  it("soft-fails missing fields, circular args, throwing getters, and malformed results", () => {
    const tracker = createToolRepetitionTracker();
    const circular: Record<string, unknown> = { secret: "never-return-this" };
    circular.self = circular;
    const throwing = Object.defineProperty({}, "value", { enumerable: true, get: () => { throw new Error("private getter text"); } });

    expect(() => tracker.record({})).not.toThrow();
    expect(() => tracker.record({ call: { name: "web_search", arguments: circular }, result: null })).not.toThrow();
    expect(() => tracker.record({ call: { name: "browser_open", arguments: throwing }, result: { ok: true } })).not.toThrow();
    const decision = tracker.record({ call: { name: 42, arguments: "malformed" }, result: { ok: "yes" } });
    expect(decision.action).toBe("continue");
    expect(JSON.stringify(decision)).not.toContain("never-return-this");
    expect(JSON.stringify(decision)).not.toContain("private getter text");
  });
});
