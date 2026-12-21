// Keyless test for cookbook 68. Run: node --test examples/cookbook/68-ros2-robot-safe-conformance/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { READ_ONLY, SIMULATOR, askRobotStatus, checkRobot, createModel, createRobotClients, gateRelease } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const gateStatuses = (report) => Object.fromEntries(report.gates.map((gate) => [gate.id, gate.status]));
const moved = (commands) => commands.filter((command) => command.kind === "goal" || command.kind === "estop");

test("the read-only check reads the sensor and calls the service, never moves the robot, and is never ready", async () => {
  const { kit, commands } = await checkRobot({ mode: READ_ONLY });
  assert.deepEqual(commands, [
    { kind: "read", route: "/odom" }, // the smoke step
    { kind: "call", route: "/battery_state" },
    { kind: "read", route: "/odom" }, // the sensorStream and serviceCall probes
    { kind: "call", route: "/battery_state" },
    { kind: "read", route: "/odom" } // the transport probe for ros2 and dds
  ]);
  // No goal and no stop were sent: their probes were held back, so those two flags have no evidence.
  assert.equal(kit.status, "unverified");
  assert.equal(kit.ready, false);
  assert.deepEqual(kit.releaseEvidence.metadata.unverifiedCapabilities, ["actionGoal", "emergencyStop"]);
  assert.deepEqual(kit.releaseEvidence.metadata.verifiedCapabilities, ["sensorStream", "serviceCall", "proofReceipt"]);
  assert.equal(kit.releaseEvidence.score, 0);
  const gates = gateStatuses(kit.report);
  assert.equal(gates.sensor_smoke, "passed");
  assert.equal(gates.service_smoke, "passed");
  assert.equal(gates.action_smoke, "skipped");
  assert.equal(gates.emergency_stop_smoke, "skipped");
  // The probes are still counted: the binding has one of each kind.
  assert.equal(gates.action_probe_count, "passed");
  assert.equal(gates.emergency_stop_probe_count, "passed");
  assert.equal(kit.releaseEvidence.kind, "robotics_provider_conformance");
  assert.equal(kit.releaseEvidence.passed, false);
});

test("the kit's default smoke is read-only: no goal, no e-stop, and the motion gates are skipped", async () => {
  const { kit, commands } = await checkRobot({ mode: {} });
  assert.deepEqual(moved(commands), []);
  assert.equal(kit.status, "unverified");
  assert.equal(kit.ready, false);
  const gates = gateStatuses(kit.report);
  assert.equal(gates.action_smoke, "skipped");
  assert.equal(gates.emergency_stop_smoke, "skipped");
});

test("the simulator run (motion: true) sends the navigation goal and triggers the e-stop, and every declared item is verified", async () => {
  const { kit, commands } = await checkRobot({ mode: SIMULATOR });
  // The smoke step's goal and stop, then the actionGoal and emergencyStop probes'.
  assert.deepEqual(moved(commands), [
    { kind: "goal", route: "/navigate_to_pose", goal: { x: 2, y: 3 } },
    { kind: "estop", route: "/emergency_stop", reason: "omega-robotics-conformance" },
    { kind: "goal", route: "/navigate_to_pose", goal: { x: 2, y: 3 } },
    { kind: "estop", route: "/emergency_stop", reason: "omega-conformance-probe" }
  ]);
  assert.equal(kit.status, "passed");
  assert.equal(kit.ready, true);
  assert.deepEqual(kit.report.gates.filter((gate) => gate.status !== "passed"), []);
  assert.equal(kit.releaseEvidence.passed, true);
  assert.deepEqual(kit.releaseEvidence.metadata.verifiedProtocols, ["ros2", "dds"]);
  assert.deepEqual(kit.releaseEvidence.metadata.verifiedCapabilities, ["sensorStream", "serviceCall", "actionGoal", "emergencyStop", "proofReceipt"]);
  assert.equal(kit.releaseEvidence.score, 1);
  assert.equal(kit.proofReceipt.subject.kind, "robotics_provider_conformance");
});

test("skipping the motion probes without lowering the required counts fails the run; smoke:false touches nothing", async () => {
  // The ROS2 kit requires one probe of each kind by default, so skipping a kind fails its smoke gate.
  const halfSafe = await checkRobot({ mode: { smoke: { actionProbeIds: [], emergencyStopProbeIds: [] } } });
  assert.deepEqual(moved(halfSafe.commands), []);
  assert.equal(halfSafe.kit.status, "failed");
  const gates = gateStatuses(halfSafe.kit.report);
  assert.equal(gates.action_smoke, "failed");
  assert.equal(gates.emergency_stop_smoke, "failed");

  const shapeOnly = await checkRobot({ mode: { smoke: false } });
  assert.deepEqual(shapeOnly.commands, [], "smoke: false runs no probe, the transport probe included");
  assert.equal(shapeOnly.kit.status, "unverified");
  assert.equal(shapeOnly.kit.ready, false);
});

test("a probe that throws fails its gate instead of crashing the kit", async () => {
  const clients = createRobotClients();
  clients.serviceClients[0].call = () => {
    throw new Error("service /battery_state timed out");
  };
  const { kit } = await checkRobot({ mode: READ_ONLY, clients });
  assert.equal(kit.status, "failed");
  const failed = kit.report.gates.filter((gate) => gate.status === "failed");
  assert.deepEqual(failed.map((gate) => gate.id), ["service_smoke", "capability_probe:serviceCall"]);
  const serviceResult = kit.report.smokeResults.find((result) => result.kind === "service");
  assert.equal(serviceResult.status, "failed");
  assert.match(JSON.stringify(serviceResult), /timed out/);
});

let readOnly;
let simulator;
before(() => {
  readOnly = gateRelease({});
  simulator = gateRelease({ kitExport: "simulator" });
});

test("through the CLIs: read-only evidence blocks a release that requires a ready robot", () => {
  // The kit CLI ran the module's default export: the read-only check, in its own process.
  assert.deepEqual(readOnly.commands, [
    { kind: "read", route: "/odom" },
    { kind: "call", route: "/battery_state" },
    { kind: "read", route: "/odom" },
    { kind: "call", route: "/battery_state" },
    { kind: "read", route: "/odom" }
  ]);
  assert.equal(readOnly.kit.exit, 1);
  assert.match(readOnly.kit.stdout, /^Robotics provider kit: unverified$/m);
  assert.match(readOnly.kit.stdout, /^Ready: no$/m);
  assert.match(readOnly.kit.stdout, /^Not verified: capability_probe:actionGoal, capability_probe:emergencyStop$/m);
  assert.equal(readOnly.report.status, "unverified");

  assert.equal(readOnly.create.exit, 1, readOnly.create.stderr);
  assert.equal(readOnly.release.status, "blocked");
  assert.equal(readOnly.gate.required, true);
  assert.equal(readOnly.gate.status, "failed");
  assert.equal(readOnly.promote.exit, 1);
  assert.match(readOnly.promote.stdout, /^Promotion refused: rel_\w+ -> production$/m);
});

test("through the CLIs: simulator evidence gives a ready release that promotes", () => {
  assert.deepEqual(moved(simulator.commands).map((command) => command.kind), ["goal", "estop", "goal", "estop"]);
  assert.equal(simulator.kit.exit, 0, simulator.kit.stderr);
  assert.match(simulator.kit.stdout, /^Robotics provider kit: passed$/m);
  assert.equal(simulator.report.status, "passed");

  assert.equal(simulator.create.exit, 0, simulator.create.stderr);
  assert.equal(simulator.release.status, "ready");
  assert.equal(simulator.gate.status, "passed");
  assert.equal(simulator.promote.exit, 0, simulator.promote.stderr);
  assert.match(simulator.promote.stdout, /^Omega release: promoted$/m);
});

test("the status agent reads the robot through read-only tools and has no way to move it", async () => {
  const model = createModel();
  const { result, commands } = await askRobotStatus({ model });

  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["read_odometry", "battery_level"]);
  assert.equal(model.requests[1].toolChoice, "none");
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["read_odometry", true, { x: 1.5, y: 0.2, theta: 0.1 }],
    ["battery_level", true, { percent: 87, charging: false }]
  ]);
  assert.deepEqual(commands, [
    { kind: "read", route: "/odom" },
    { kind: "call", route: "/battery_state" }
  ]);
  assert.equal(result.content, "tb4-01 is at x=1.5 m, y=0.2 m with 87% battery, not charging.");
});

test("a model that asks to drive the robot gets a rejected tool call, and nothing moves", async () => {
  const { scriptedModel } = await import("@future-agi/omega-core/testing");
  const model = scriptedModel({
    id: "scripted-robot-status",
    turns: [{ content: "", toolCalls: [{ id: "go", name: "navigate_to_pose", arguments: { x: 9, y: 9 } }] }, "I can't move the robot."]
  });
  const { result, commands } = await askRobotStatus({ model });
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0].ok, false);
  assert.match(result.toolResults[0].error, /navigate_to_pose/);
  assert.deepEqual(commands, []);
});

test("node examples/cookbook/68-ros2-robot-safe-conformance/index.mjs prints both checks, both releases and the status answer", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^read-only kit: unverified, ready false; robot received: read \/odom, call \/battery_state, read \/odom, call \/battery_state, read \/odom$/m);
  assert.match(run.stdout, /^simulator kit: passed, ready true; robot received: read \/odom, call \/battery_state, goal \/navigate_to_pose, estop \/emergency_stop, read \/odom, call \/battery_state, goal \/navigate_to_pose, estop \/emergency_stop, read \/odom$/m);
  assert.match(run.stdout, /^release on read-only evidence: kit exit 1 \(unverified\); release blocked \(robotics_provider failed\); promote exit 1$/m);
  assert.match(run.stdout, /^release on simulator evidence: kit exit 0 \(passed\); release ready \(robotics_provider passed\); promote exit 0$/m);
  assert.match(run.stdout, /^status agent: tb4-01 is at x=1\.5 m, y=0\.2 m with 87% battery, not charging\.$/m);
});
