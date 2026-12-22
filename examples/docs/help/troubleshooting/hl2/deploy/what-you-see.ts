// The "What you see" blocks of the Deploy troubleshooting page, and the fixes that are commands. Each
// case runs the built CLI in a fresh temporary directory with no credentials; the health endpoint and
// the model endpoint are servers on 127.0.0.1 in this process. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> <case>
import assert from "node:assert/strict";
import { closedUrl, serve, Shell } from "./shell.ts";
import { startModelEndpoint } from "../../../../deploy/web-gui/model-endpoint.ts";

const SPEC = { id: "nightly-digest", name: "Nightly digest", instructions: "Write tonight's digest.", model: "echo" };
const QUEUE = 'omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite';
const CHECK = "omega deployment check --id support-api --kind kubernetes --environment production";

type Case = (shell: Shell) => Promise<void>;

export const CASES: Readonly<Record<string, Case>> = {
  serve: async (shell) => {
    await shell.sh("omega serve");
  },
  "missing-base-url": async (shell) => {
    shell.write("omega.agent.json", JSON.stringify(SPEC));
    await shell.sh(QUEUE, true);
    await shell.sh("omega worker --run-store .omega/runs.sqlite --provider chat-completions --max-runs 1");
  },
  "provider-id": async (shell) => {
    shell.write("omega.agent.json", JSON.stringify({ ...SPEC, model: "digest-model" }));
    await shell.sh(QUEUE, true);
    const env = "OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=local-model";
    await shell.sh(`${env} omega worker --run-store .omega/runs.sqlite --provider chat-completions --max-runs 1`);
  },
  "fix-provider-id": async (shell) => {
    shell.write("omega.agent.json", JSON.stringify({ ...SPEC, model: "digest-model" }));
    const endpoint = await startModelEndpoint(() => "Three alerts overnight, all resolved.");
    try {
      await shell.sh(QUEUE, true);
      const env = `OMEGA_MODEL_BASE_URL=${endpoint.baseUrl} OMEGA_MODEL=local-model`;
      const worker = `${env} omega worker --run-store .omega/runs.sqlite --provider chat-completions`;
      const failed = await shell.sh(`${worker} --max-runs 1`, true);
      assert.equal(failed.status, 2);
      assert.match(failed.output, /No provider is registered for model 'digest-model'/);
      const corrected = `${worker} --model digest-model --max-runs 1`;
      const idle = await shell.sh(corrected, true);
      assert.equal(idle.status, 0);
      assert.match(idle.output, /Dispatched: 0/);
      // Failed is terminal. Re-submit the same spec/input into this same store before draining.
      await shell.sh(QUEUE, true);
      await shell.sh(corrected);
    } finally {
      await endpoint.close();
    }
  },
  "server-unreachable": async (shell) => {
    await shell.sh(`omega worker --server ${await closedUrl()} --max-runs 1`);
  },
  health: async (shell) => {
    await shell.sh(`${CHECK} --endpoint ${await closedUrl()}/healthz --expected-status 200 --out deployment.json`);
    await shell.sh(`node -p 'require("./deployment.json").health.error'`);
  },
  readiness: async (shell) => {
    const health = await serve(() => ({ status: 200, body: { status: "ok" } }));
    try {
      await shell.sh(
        `${CHECK} --endpoint ${health.url}/healthz --expected-status 200 --adapter kubernetes ` +
          "--required-capability health_check,rollback --observed-capability health_check " +
          "--credential-ref OPENAI_API_KEY --out deployment.json"
      );
      await shell.sh(
        `node -e 'for (const f of require("./deployment.json").target.metadata.deploymentAdapterReadiness.findings) console.log(f.kind, "-", f.summary)'`
      );
    } finally {
      await health.close();
    }
  },
  login: async (shell) => {
    await shell.sh("omega login openai --oauth < /dev/null", false, /Refusing without acknowledgment/);
  }
};

export async function main(name = "serve"): Promise<{ transcript: string; statuses: number[] }> {
  const run = CASES[name];
  if (run === undefined) throw new Error(`Unknown case ${name}; known: ${Object.keys(CASES).join(", ")}`);
  const shell = new Shell();
  try {
    await run(shell);
    return { transcript: shell.transcript, statuses: shell.statuses };
  } finally {
    shell.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main(process.argv[2])).transcript);
