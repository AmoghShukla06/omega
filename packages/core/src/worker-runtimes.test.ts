import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalSandbox,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  isOmegaWorkerRuntimeAdmission,
  isOmegaWorkerRuntimeContract,
  isOmegaWorkerRuntimeSession,
  isOmegaWorkerRuntimeSessionEval,
  omegaWorkerRuntimeAdmissionToJson,
  evaluateOmegaWorkerRuntimeSession,
  omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput,
  omegaWorkerRuntimeContractToJson,
  omegaWorkerRuntimeSessionEvalToJson,
  omegaWorkerRuntimeSessionToJson,
  summarizeOmegaWorkerRuntimeAdmission,
  summarizeOmegaWorkerRuntimeSessionEval,
  runOmegaWorkerRuntimeSession
} from "./index.js";

describe("worker runtime protocol", () => {
  it("normalizes a terminal worker into structured runtime events", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-"));
    try {
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "runtime:terminal-worker",
        createdAt: "2026-06-01T14:00:00.000Z",
        name: "Terminal Worker Runtime",
        command: process.execPath,
        args: [
          "-e",
          [
            "const chunks=[];",
            "process.stdin.on('data', d => chunks.push(d));",
            "process.stdin.on('end', () => {",
            "const task=Buffer.concat(chunks).toString();",
            "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'received '+task,evidenceRefs:['proof:runtime-progress']}));",
            "console.log('OMEGA_EVENT '+JSON.stringify({kind:'artifact',content:{path:'dist/result.txt'},artifactRefs:['artifact:result']}));",
            "console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'done',evidenceRefs:['proof:runtime-result']}));",
            "});"
          ].join("")
        ],
        eventPrefixes: ["OMEGA_TURN", "OMEGA_EVENT"],
        capabilityRefs: ["code_edit", "test_execution", "shell"],
        metadata: {
          adapterClass: "terminal"
        }
      });

      const session = await runOmegaWorkerRuntimeSession(contract, {
        task: "build runtime protocol",
        sandbox: new LocalSandbox(root),
        sessionId: "runtime-session-terminal-worker",
        evidenceRefs: ["proof:runtime-session"]
      });

      expect(isOmegaWorkerRuntimeContract(contract)).toBe(true);
      expect(isOmegaWorkerRuntimeSession(session)).toBe(true);
      expect(omegaWorkerRuntimeContractToJson(contract)).toMatchObject({
        protocol: "omega-worker-runtime-contract/v0",
        runtimeId: "runtime:terminal-worker"
      });
      expect(omegaWorkerRuntimeSessionToJson(session)).toMatchObject({
        protocol: "omega-worker-runtime-session/v0",
        sessionId: "runtime-session-terminal-worker",
        runtimeId: "runtime:terminal-worker",
        status: "succeeded",
        exitCode: 0,
        events: [
          expect.objectContaining({
            protocol: "omega-worker-runtime-event/v0",
            kind: "progress",
            source: "stdout",
            content: "received build runtime protocol",
            evidenceRefs: ["proof:runtime-progress"]
          }),
          expect.objectContaining({
            kind: "artifact",
            artifactRefs: ["artifact:result"]
          }),
          expect.objectContaining({
            kind: "result",
            evidenceRefs: ["proof:runtime-result"]
          })
        ],
        parseErrors: [],
        evidenceRefs: ["proof:runtime-session"]
      });
      expect(session.summary).toContain("parsed 3 events");

      const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
        evalId: "runtime-session-terminal-worker-eval",
        minimumScore: 0.9
      });
      expect(isOmegaWorkerRuntimeSessionEval(evaluation)).toBe(true);
      expect(omegaWorkerRuntimeSessionEvalToJson(evaluation)).toMatchObject({
        protocol: "omega-worker-runtime-session-eval/v0",
        evalId: "runtime-session-terminal-worker-eval",
        status: "passed",
        score: 1,
        metrics: expect.objectContaining({
          events: 3,
          resultEvents: 1,
          artifactEvents: 1,
          parseErrors: 0,
          evidenceCoverageRate: 1
        }),
        findings: []
      });
      expect(summarizeOmegaWorkerRuntimeSessionEval(evaluation)).toMatchObject({
        status: "passed",
        score: 1,
        events: 3,
        resultEvents: 1
      });

      const admission = createOmegaWorkerRuntimeAdmission({
        admissionId: "runtime-terminal-worker-admission",
        contract,
        session,
        evaluation
      });
      expect(isOmegaWorkerRuntimeAdmission(admission)).toBe(true);
      expect(omegaWorkerRuntimeAdmissionToJson(admission)).toMatchObject({
        protocol: "omega-worker-runtime-admission/v0",
        admissionId: "runtime-terminal-worker-admission",
        runtimeId: "runtime:terminal-worker",
        status: "passed",
        ready: true,
        gates: expect.arrayContaining([
          expect.objectContaining({ id: "session_eval_status", status: "passed" }),
          expect.objectContaining({ id: "delegated_adapter_lowering", status: "passed" })
        ]),
        delegatedAdapterManifest: expect.objectContaining({
          protocol: "omega-delegated-worker-adapter-manifest/v0",
          command: process.execPath,
          metadata: expect.objectContaining({
            runtimeId: "runtime:terminal-worker"
          })
        })
      });
      expect(summarizeOmegaWorkerRuntimeAdmission(admission)).toMatchObject({
        status: "passed",
        ready: true,
        evalScore: 1,
        failedGates: 0
      });

      const adapterInput = omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput(contract, {
        adapterId: "worker-adapter-terminal-runtime",
        roles: ["implementer"]
      });
      expect(adapterInput).toMatchObject({
        adapterId: "worker-adapter-terminal-runtime",
        command: process.execPath,
        taskDelivery: "stdin",
        supportsStreaming: true,
        metadata: expect.objectContaining({
          protocol: "omega-worker-runtime-contract/v0",
          runtimeId: "runtime:terminal-worker"
        })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("answers worker runtime questions through a supervisor control file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-control-"));
    try {
      const controlFilePath = ".omega/worker-control/runtime-control.jsonl";
      const contract = createOmegaWorkerRuntimeContract({
        runtimeId: "runtime:control-worker",
        createdAt: "2026-06-01T14:10:00.000Z",
        name: "Control Worker Runtime",
        command: process.execPath,
        args: [
          "-e",
          [
            "const fs=require('fs');",
            "const chunks=[];",
            "const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));",
            "process.stdin.on('data', d => chunks.push(d));",
            "process.stdin.on('end', async () => {",
            "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
            "if(!control){ console.error('missing control file'); process.exit(3); }",
            "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Which path should I use?',evidenceRefs:['proof:runtime-question']}));",
            "let answer='';",
            "for(let i=0;i<80;i++){",
            "if(fs.existsSync(control)){",
            "const text=fs.readFileSync(control,'utf8').trim();",
            "if(text){ const lines=text.split(/\\r?\\n/).filter(Boolean); answer=JSON.parse(lines[lines.length-1]).content; break; }",
            "}",
            "await sleep(25);",
            "}",
            "console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'answer '+answer,evidenceRefs:['proof:runtime-result']}));",
            "});"
          ].join("")
        ],
        taskDelivery: "stdin",
        capabilityRefs: ["code_edit", "shell"]
      });

      const session = await runOmegaWorkerRuntimeSession(contract, {
        task: "ask supervisor before editing",
        sandbox: new LocalSandbox(root),
        sessionId: "runtime-session-control-worker",
        controlFilePath,
        supervisorAnswers: [
          {
            content: "use-path-alpha",
            evidenceRefs: ["proof:supervisor-answer"]
          }
        ],
        evidenceRefs: ["proof:runtime-control-session"]
      });

      expect(omegaWorkerRuntimeSessionToJson(session)).toMatchObject({
        protocol: "omega-worker-runtime-session/v0",
        sessionId: "runtime-session-control-worker",
        status: "succeeded",
        controlFilePath,
        events: [
          expect.objectContaining({
            kind: "question",
            content: "Which path should I use?"
          }),
          expect.objectContaining({
            kind: "result",
            content: "answer use-path-alpha"
          })
        ],
        controlRecords: [
          expect.objectContaining({
            protocol: "omega-worker-control-channel/v0",
            kind: "answer",
            content: "use-path-alpha",
            source: "runtime_input",
            evidenceRefs: expect.arrayContaining(["proof:supervisor-answer"])
          })
        ]
      });
      const controlText = await readFile(path.join(root, controlFilePath), "utf8");
      expect(JSON.parse(controlText.trim())).toMatchObject({
        protocol: "omega-worker-control-channel/v0",
        kind: "answer",
        content: "use-path-alpha",
        runtimeId: "runtime:control-worker"
      });

      const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
        evalId: "runtime-session-control-worker-eval",
        minimumScore: 0.9,
        requireControlAnswer: true,
        requireAnsweredQuestions: true
      });
      expect(omegaWorkerRuntimeSessionEvalToJson(evaluation)).toMatchObject({
        protocol: "omega-worker-runtime-session-eval/v0",
        evalId: "runtime-session-control-worker-eval",
        status: "passed",
        metrics: expect.objectContaining({
          questionEvents: 1,
          controlAnswers: 1,
          answeredQuestionRate: 1
        }),
        findings: []
      });

      const admission = createOmegaWorkerRuntimeAdmission({
        admissionId: "runtime-control-worker-admission",
        contract,
        session,
        evaluation
      });
      expect(omegaWorkerRuntimeAdmissionToJson(admission)).toMatchObject({
        protocol: "omega-worker-runtime-admission/v0",
        admissionId: "runtime-control-worker-admission",
        status: "passed",
        ready: true,
        summary: expect.objectContaining({
          controlAnswers: 1
        })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not make the sandbox wait for the events it reads, so output that follows a slow event is not dropped", async () => {
    const contract = createOmegaWorkerRuntimeContract({ runtimeId: "runtime:observer", name: "Observer", command: "worker" });
    const answers: unknown[] = [];
    const session = await runOmegaWorkerRuntimeSession(contract, {
      task: "report",
      sandbox: {
        mode: "none",
        run: async (command) => {
          answers.push(command.onStdoutChunk?.("OMEGA_TURN {\"kind\":\"progress\",\"content\":\"working\"}\n"));
          answers.push(command.onStderrChunk?.("OMEGA_TURN {\"kind\":\"result\",\"content\":\"done\"}\n"));
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
      }
    });
    expect(answers).toEqual([undefined, undefined]);
    expect(session.events.map((event) => event.content)).toEqual(["working", "done"]);
  });
});
