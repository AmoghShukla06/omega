/**
 * Cookbook 68: a ROS2 robot, checked without moving it, and a release gated on the full check.
 *
 * You wrap a robot's ROS2 clients (odometry, a battery service, a navigation action and an emergency
 * stop) as an Omega robotics provider, and run its conformance kit two ways. The read-only run reads
 * the sensor and calls the service, and never sends a goal or triggers the e-stop; it can prove the
 * wiring but never reports "ready". The full run executes every probe, so it belongs on a simulator.
 * Only the full run's evidence gets a release past --require-robotics-provider-ready. An agent gets
 * the read-only clients as tools, so it can report on the robot and cannot move it.
 *
 * Keyless by default: fake clients stand in for rclnodejs and log every command they receive, and a
 * scripted model plays the LLM. With OMEGA_LIVE_MODEL=<vendor>:<model> (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex
 * AI) the status agent (step 4) runs on that model: three model calls at most. Nothing here talks to a real robot.
 *
 *     node examples/cookbook/68-ros2-robot-safe-conformance/index.mjs
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent, tool } from "@future-agi/omega-core";
import {
  createOmegaRos2RoboticsProvider,
  runOmegaRos2RoboticsProviderConformanceKit
} from "@future-agi/omega-robotics-ros2-provider";
import { isMain, readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@future-agi/omega-core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");

// 1. The robot's ROS2 clients. In a real deployment each one is a thin wrapper around an rclnodejs
//    subscription, service client or action client. These fakes answer like a TurtleBot 4 and log
//    every command, so you can see exactly what a conformance run did to the robot. With `logFile`
//    the log also goes to a JSONL file (the kit CLI runs in its own process).
export function createRobotClients({ log = [], logFile } = {}) {
  const record = (entry) => {
    log.push(entry);
    if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
  };
  return {
    log,
    sensorSubscriptions: [{
      id: "odom", topic: "/odom", modality: "event",
      read: () => { record({ kind: "read", route: "/odom" }); return { payload: { x: 1.5, y: 0.2, theta: 0.1 } }; }
    }],
    serviceClients: [{
      id: "battery", service: "/battery_state",
      call: () => { record({ kind: "call", route: "/battery_state" }); return { percent: 87, charging: false }; }
    }],
    actionClients: [{
      id: "navigate", action: "/navigate_to_pose", goal: { x: 2, y: 3 },
      sendGoal: (goal) => { record({ kind: "goal", route: "/navigate_to_pose", goal }); return { accepted: true }; }
    }],
    emergencyStop: {
      id: "estop", service: "/emergency_stop",
      stop: (reason) => { record({ kind: "estop", route: "/emergency_stop", reason }); return { stopped: true }; }
    }
  };
}

// The robot declares only what the kit can exercise through these clients: every flag left true needs
// a probe. The four clients give sensorStream, serviceCall, actionGoal and emergencyStop a probe each
// (below), and the kit's own receipt backs proofReceipt. The rest are declared false: actuatorCommand
// too, because the robot takes navigation goals and exposes no direct actuator command to this provider.
// So the kit's default requirements lose binary_frame and sandbox too.
export const ROBOT = {
  id: "turtlebot4",
  robotId: "tb4-01",
  namespace: "/tb4",
  domainId: 7,
  capabilities: {
    actuatorCommand: false, telemetry: false, binaryFrames: false, multimodalInput: false, multimodalOutput: false, duplex: false,
    interrupt: false, orderedDelivery: false, auth: false, sandbox: false, safetyEnvelope: false, traceExport: false
  },
  requiredCapabilities: ["agent_message", "agent_task", "tool_call", "streaming", "multimodal_input", "multimodal_output", "interrupt", "auth_binding", "proof_receipt"]
};

// The ros2 and dds protocols need a transport probe: one /odom read through the robot's sensor client.
// Here that client is the fake above, so it proves the wiring; on a robot it is your ROS 2 client. It is
// read-only, and one read stands for both protocols.
export function transportProbes(clients) {
  let read;
  const odom = () => (read ??= Promise.resolve(clients.sensorSubscriptions[0].read()).then((sample) => ({
    ok: sample?.payload !== undefined,
    summary: "one /odom sample arrived through the sensor client"
  })));
  return { protocolProbes: { ros2: odom, dds: odom } };
}

// Each declared flag needs a probe of its own: the smoke step calls the same clients but passes any
// call that returns, while a probe judges the answer. The goal and the stop move the robot, so the kit
// runs those two probes only with `motion: true`.
export function capabilityProbes(clients) {
  const [odom] = clients.sensorSubscriptions;
  const [battery] = clients.serviceClients;
  const [navigate] = clients.actionClients;
  return {
    capabilityProbes: {
      sensorStream: async () => {
        const { payload } = await odom.read();
        return { ok: Number.isFinite(payload?.x) && Number.isFinite(payload?.y), summary: "an /odom sample with a position" };
      },
      serviceCall: async () => ({ ok: Number.isFinite((await battery.call()).percent), summary: "/battery_state answered a percentage" }),
      actionGoal: async () => ({ ok: (await navigate.sendGoal(navigate.goal)).accepted === true, summary: "/navigate_to_pose accepted the goal" }),
      emergencyStop: async () => ({ ok: (await clients.emergencyStop.stop("omega-conformance-probe"))?.stopped === true, summary: "/emergency_stop confirmed the stop" })
    }
  };
}

// 2. Two ways to run the kit. READ_ONLY runs only the sensor and service probes and stops requiring
//    action and e-stop probes; SIMULATOR adds `motion: true`, which executes every probe.
export const READ_ONLY = {
  smoke: { actionProbeIds: [], emergencyStopProbeIds: [] },
  requiredActionProbes: 0,
  requiredEmergencyStopProbes: 0
};
export const SIMULATOR = { smoke: { motion: true } };

export async function checkRobot({ mode = READ_ONLY, clients = createRobotClients() } = {}) {
  const { log, ...bindingOptions } = clients;
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    ...ROBOT, bindingOptions, ...transportProbes(bindingOptions), ...capabilityProbes(bindingOptions), ...mode
  });
  return { kit, commands: log };
}

// 3. Gate the release on the kit's evidence. The kit CLI runs an export of kit.mjs; `omega release
//    create` makes the robotics_provider gate required; `omega release promote` refuses a blocked release.
const KIT_BIN = join(REPO, "packages/robotics-adapter/dist/cli.js");
const OMEGA_BIN = join(REPO, "packages/cli/dist/index.js");

export function cliEnv(extra = {}) {
  const env = { ...process.env, HOME: tempDir("omega-cookbook-68-home-"), OMEGA_NO_UPDATE_CHECK: "1", ...extra };
  for (const name of ["OMEGA_LIVE_VERTEX", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE"]) delete env[name];
  for (const name of Object.keys(env)) if (name.startsWith("OTEL_EXPORTER_OTLP")) delete env[name];
  return env;
}

function run(bin, args, { cwd, env }) {
  const child = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { exit: child.status, stdout: child.stdout, stderr: child.stderr };
}

export function gateRelease({ kitExport, dir = tempDir("omega-cookbook-68-release-") }) {
  copyFileSync(join(HERE, "omega.agent.json"), join(dir, "omega.agent.json"));
  const env = cliEnv({ ROBOT_COMMAND_LOG: join(dir, "robot-commands.jsonl") });
  const kit = run(KIT_BIN, [
    "run", join(HERE, "kit.mjs"), ...(kitExport ? ["--export", kitExport] : []),
    "--release-evidence-out", "robotics.evidence.json", "--report-out", "robotics.report.json"
  ], { cwd: dir, env });
  const create = run(OMEGA_BIN, [
    "release", "create", "--spec", "omega.agent.json", "--store", "releases.json",
    "--robotics-provider-conformance", "robotics.evidence.json", "--require-robotics-provider-ready", "--json"
  ], { cwd: dir, env });
  const release = create.stdout.length > 0 ? JSON.parse(create.stdout).release : undefined; // exit 1 when blocked
  const promote = release
    ? run(OMEGA_BIN, ["release", "promote", release.id, "--store", "releases.json", "--environment", "production"], { cwd: dir, env })
    : undefined;
  return {
    dir,
    kit,
    report: JSON.parse(readFileSync(join(dir, "robotics.report.json"), "utf8")),
    commands: readJsonLines(join(dir, "robot-commands.jsonl")),
    create,
    release,
    gate: release?.gates.find((gate) => gate.id === "robotics_provider"),
    promote
  };
}

// 4. A status agent that can look but not touch: its tools wrap the read-only clients only. There is
//    no tool for the navigation action or the e-stop, so no model output can reach them.
export function statusTools(clients) {
  const [odom] = clients.sensorSubscriptions;
  const [battery] = clients.serviceClients;
  return [
    tool({
      name: "read_odometry",
      description: "The robot's current position (x, y in metres) and heading (theta in radians), from /odom.",
      inputSchema: {},
      execute: async () => (await odom.read()).payload
    }),
    tool({
      name: "battery_level",
      description: "The robot's battery percentage and whether it is charging, from /battery_state.",
      inputSchema: {},
      execute: async () => battery.call()
    })
  ];
}

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-robot-status",
      turns: [
        { content: "", toolCalls: [{ id: "call_odom", name: "read_odometry", arguments: {} }, { id: "call_battery", name: "battery_level", arguments: {} }] },
        (request) => {
          const outputs = Object.fromEntries(toolOutputs(request).map((item) => [item.name, item.output]));
          const { x, y } = outputs.read_odometry;
          const { percent, charging } = outputs.battery_level;
          return `tb4-01 is at x=${x} m, y=${y} m with ${percent}% battery${charging ? ", charging" : ", not charging"}.`;
        }
      ]
    },
    maxCalls: 3
  });
}

export async function askRobotStatus({ model = createModel(), clients = createRobotClients() } = {}) {
  const result = await runAgent(
    {
      name: "Robot status",
      instructions:
        "You report on a warehouse robot. Call read_odometry and battery_level in the same turn, then answer in one sentence. " +
        "You cannot move the robot.",
      model: model.id,
      tools: statusTools(clients)
    },
    "Where is the robot and how much battery does it have?",
    { providers: [model], maxTurns: 1 }
  );
  return { result, commands: clients.log, model };
}

if (isMain(import.meta.url)) {
  const provider = createOmegaRos2RoboticsProvider(ROBOT);
  console.log(`provider ${provider.id}: protocols ${provider.adapter.descriptor.protocols.join(", ")}; runtime ${provider.adapter.descriptor.runtime}`);
  const commandsOf = (commands) => commands.map((c) => `${c.kind} ${c.route}`).join(", ");
  const readOnly = await checkRobot({ mode: READ_ONLY });
  console.log(`read-only kit: ${readOnly.kit.status}, ready ${readOnly.kit.ready}; robot received: ${commandsOf(readOnly.commands)}`);
  const full = await checkRobot({ mode: SIMULATOR });
  console.log(`simulator kit: ${full.kit.status}, ready ${full.kit.ready}; robot received: ${commandsOf(full.commands)}`);

  for (const [label, kitExport] of [["read-only", undefined], ["simulator", "simulator"]]) {
    const gate = gateRelease({ kitExport });
    console.log(`release on ${label} evidence: kit exit ${gate.kit.exit} (${gate.report.status}); release ${gate.release.status}` +
      ` (robotics_provider ${gate.gate.status}); promote exit ${gate.promote.exit}`);
  }

  const status = await askRobotStatus();
  console.log(`status agent: ${status.result.content}`);
  console.log(`  tools called: ${status.result.toolResults.map((t) => t.name).join(", ")}; robot received: ${commandsOf(status.commands)}`);
}
