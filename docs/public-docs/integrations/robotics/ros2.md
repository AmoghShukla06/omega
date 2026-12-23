# ROS 2
<!-- page: type=integration status=ready evidence=ci vendor=ros2 package=@omega/robotics-ros2-provider import=@omega/robotics-ros2-provider applies-to=sdk,cli -->

> **Experimental package surface:** `@omega/robotics-ros2-provider`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

Check a ROS 2 robot's wiring. You describe the robot, wrap your own ROS 2 clients as probes, and run a conformance kit that produces a report, release evidence and a proof receipt.

## At a glance

<!-- table: matrix -->
| Capability | Supported | Notes |
| --- | --- | --- |
| Describe a ROS 2 robot | yes | Protocols `ros2` and `dds`, runtime `ros2-node`, namespace and domain id |
| Bind your subscriptions, services, actions and emergency stops | yes | Plain objects around your own ROS 2 code |
| A check that does not move the robot | yes | Reads sensors and calls services only; it cannot report ready |
| A full check on a simulator | yes | Sends every goal and triggers every stop; the only way to report ready |
| Release evidence and a proof receipt | yes | `omega release create --require-robotics-provider-ready` gates on them |
| A ROS 2 client library | no | The packages open no ROS 2 connection; bring your own, such as rclnodejs or rosbridge. Tested live against ROS 2 Jazzy through rosbridge: [Run it against a real ROS 2 graph](#run-it-against-a-real-ros-2-graph) |
| Agent tools for the robot | no | Write `tool()`s over the clients you choose to expose |
| Checks that `ROS_DOMAIN_ID` is set | no | The variable is recorded, not read |

- **Import:** `import { runOmegaRos2RoboticsProviderConformanceKit } from "@omega/robotics-ros2-provider"`; the vendor-neutral kit is `@omega/robotics-adapter`.
- **CLI:** `omega-robotics-provider-kit` (`packages/robotics-adapter/dist/cli.js` in the checkout) and `omega release`.
- **Environment:** `ROS_DOMAIN_ID`, recorded as the robot's domain variable. The `OMEGA_ROBOTICS_ROS2_*` constants name the package, kind and adapter family.
- **Reference:** [`@omega/robotics-ros2-provider`](../../reference/packages/robotics-ros2-provider.md), [`@omega/robotics-adapter`](../../reference/packages/robotics-adapter.md), [every option](ros2-options.md).

<details><summary>Source</summary>

The provider and its defaults (`packages/robotics-ros2-provider/src/index.ts:121-207`); it imports no ROS 2 library and calls only the functions you pass (`packages/robotics-ros2-provider/src/index.ts:1-22`, `packages/robotics-ros2-provider/src/index.ts:288-329`). The kit bin (`packages/robotics-adapter/package.json:12-14`). Both packages are private workspace packages (`packages/robotics-ros2-provider/package.json:4`, `packages/robotics-adapter/package.json:4`).

</details>

## When to use

- **Before an agent relies on a robot**: the read-only check proves the wiring without moving it ([Minimal example](#minimal-example)).
- **In CI against a simulator, before a release**: [Gate a release on the check](#gate-a-release-on-the-check).
- **An agent that may read the robot but not move it**: [An agent that can look but not touch](#an-agent-that-can-look-but-not-touch).

## When not to use

- **To talk to ROS 2**: the provider opens no connection; wrap rclnodejs or rosbridge ([a real ROS 2 graph](#run-it-against-a-real-ros-2-graph)).
- **A robot not on ROS 2**: [Robots that are not on ROS 2](#robots-that-are-not-on-ros-2).
- **Control loops**: keep them in ROS 2 nodes; an agent [sends goals](#an-agent-that-can-look-but-not-touch).
- **As a safety system**: the kit checks [that a stop is wired](#read-only-and-full-checks), not that the robot is safe.

## Set up

<!-- steps -->
### Build the checkout

The robotics packages are open source (Apache-2.0) and published as `@future-agi/omega-robotics-adapter` and `@future-agi/omega-robotics-ros2-provider`. In this repository they resolve by their workspace names after a build.

```text title="Not run by CI"
pnpm install && pnpm build
```

### Wrap your ROS 2 clients

The provider binds four kinds of client: sensor subscriptions, service clients, action clients and emergency stops. Each is a plain object with an id, a ROS 2 name and one function that calls ROS 2 code:

<!-- include: examples/docs/integrations/ix2/ros2/wrap-clients.ts#L7-L45 -->
```ts
/** Your ROS 2 node: the latest odometry, service calls and action goals. */
export interface TurtleBotNode {
  latestOdometry(): Promise<{ x: number; y: number; theta: number }>;
  callService(service: string, request?: JsonObject): Promise<JsonObject>;
  sendGoal(action: string, goal: JsonObject): Promise<JsonObject>;
}

export function turtlebotClients(node: TurtleBotNode): OmegaRos2RoboticsBindingOptions {
  return {
    sensorSubscriptions: [
      {
        id: "odom",
        topic: "/odom",
        modality: "event",
        read: async () => ({ payload: await node.latestOdometry() }) // (1)
      }
    ],
    serviceClients: [
      {
        id: "battery",
        service: "/battery_state",
        call: (request) => node.callService("/battery_state", request)
      }
    ],
    actionClients: [
      {
        id: "navigate",
        action: "/navigate_to_pose",
        goal: { x: 2, y: 3 }, // (2)
        sendGoal: (goal) => node.sendGoal("/navigate_to_pose", goal ?? {})
      }
    ],
    emergencyStop: {
      id: "estop",
      service: "/emergency_stop",
      stop: (reason) => node.callService("/emergency_stop", { reason: reason ?? "" }) // (3)
    }
  };
}
```

<!-- annotations -->
1. A sensor read returns the sample the kit stores in its report.
2. The goal the kit sends when a check runs this action. It moves the robot.
3. The kit passes a reason to every stop it triggers.

### Set the robot's domain

Run your ROS 2 code with the domain your robot uses, for example `export ROS_DOMAIN_ID=7`. The provider records the variable's name in its descriptor; your clients are what read it.
<!-- /steps -->

## Minimal example

Run the read-only check: it reads the sensor and calls the service.

<!-- include: examples/docs/integrations/ix2/ros2/check-a-robot.ts#L4-L27 -->
```ts
import { runOmegaRos2RoboticsProviderConformanceKit } from "@omega/robotics-ros2-provider";
import { turtlebotClients, type TurtleBotNode } from "./wrap-clients.ts";

export async function main(node: TurtleBotNode) {
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4", // (1)
    robotId: "tb4-01",
    namespace: "/tb4",
    domainId: 7,
    bindingOptions: turtlebotClients(node), // (2)
    smoke: { actionProbeIds: [], emergencyStopProbeIds: [] }, // (3)
    requiredActionProbes: 0,
    requiredEmergencyStopProbes: 0
  });

  console.log(`kit: ${kit.status}, ready: ${kit.ready}`); // (4)
  const probes = (status: string) => kit.report.gates
    .filter((gate) => gate.id.includes("_probe:") && gate.status === status)
    .map((gate) => gate.id.split(":")[1]);
  for (const gate of kit.report.gates.filter((g) => !g.id.includes("_probe:"))) console.log(`  ${gate.id.padEnd(28)} ${gate.status}`);
  console.log(`  verified: ${probes("passed").join(", ")}`);
  console.log(`  unverified, no probe: ${probes("unverified").join(", ")}`);
  return kit;
}
```

<!-- annotations -->
1. The robot's identity, recorded in the descriptor and the evidence.
2. The clients from the previous step, turned into probes.
3. Run no action probe and no emergency-stop probe.
4. `ready` is true only when every gate passed.

> [!NOTE]
> Tested in CI against a stand-in robot that answers like a TurtleBot 4 and logs every command; CI runs no ROS 2 and no robot.

<!-- verified-by: examples/docs/integrations/ix2/ros2/check-a-robot.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/check-a-robot-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/ix2/ros2/check-a-robot-output.ts -->
```text
kit: unverified, ready: false
  descriptor_shape             passed
  transport_binding_projection passed
  protocol_coverage            passed
  capability_coverage          passed
  modality_coverage            passed
  binding_present              passed
  sensor_probe_count           passed
  service_probe_count          passed
  action_probe_count           passed
  emergency_stop_probe_count   passed
  sensor_smoke                 passed
  service_smoke                passed
  action_smoke                 skipped
  emergency_stop_smoke         skipped
  no_secret_values             passed
  verified: proofReceipt
  unverified, no probe: sensorStream, actuatorCommand, serviceCall, actionGoal, telemetry, binaryFrames, multimodalInput, multimodalOutput, duplex, interrupt, emergencyStop, orderedDelivery, auth, sandbox, safetyEnvelope, traceExport, ros2, dds
robot received: read /odom, call /battery_state
```

No declared flag or protocol had a probe, so the kit reports `unverified`; the smoke step proves only the wiring.

## Read-only and full checks

The `smoke` option decides which probes run, and the probe minimums decide what a skipped kind means:

| Check | The robot receives | Report | `ready` |
| --- | --- | --- | --- |
| `smoke` left out: the read-only check | reads and calls | `unverified` | false |
| `smoke: { motion: true }`: the full check | every read, call, goal and stop | `passed` when every declared flag and protocol has a passing probe, `unverified` otherwise | true only when `passed` |
| `actionProbeIds: []` and `emergencyStopProbeIds: []`, minimums kept | reads and calls | `failed` | false |
| `smoke: false` | nothing | `unverified` | false |

| A declared flag or protocol | Its evidence |
| --- | --- |
| Every flag (`sensorStream` too) and protocol | A probe in `capabilityProbes` or `protocolProbes` that judges your client's answer; declare the flag `false` otherwise. The smoke step passes any call that returns, so it is not evidence |
| `proofReceipt` | Its probe, or else the report converting to a receipt, which checks the kit, not the robot |
| A flag whose probe can move the robot (`actuatorCommand`, `actionGoal`, `interrupt`, `emergencyStop`) | Its probe runs only with `motion: true`; with `smoke: false` no probe runs |

The coverage gates only compare declarations with requirements ([What is compared](ros2-options.md#what-is-compared-requiredprotocols-requiredcapabilities-and-requiredmodalities)). [Cookbook 68](../../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) passes four flag probes and one per protocol; `proofReceipt` uses the kit's receipt fallback.

> [!CAUTION]
> **Pitfall.** `smoke: { motion: true }` runs every probe: on a live robot, the kit drives it to each goal and triggers each emergency stop. Run the full check on a simulator or a robot in a safe state.

[Every smoke setting](ros2-options.md#what-runs-smoke) has a tested example with the robot's command log.

<details><summary>Source</summary>

The smoke step runs action and emergency-stop probes only when listed or with `motion` (`packages/robotics-adapter/src/index.ts:707-745`); a kind with no results fails when its minimum is above 0 and is skipped otherwise (`packages/robotics-adapter/src/index.ts:467-498`); the status and `ready` (`packages/robotics-adapter/src/index.ts:961-974`, `packages/robotics-adapter/src/index.ts:672`). The probe gates: `packages/robotics-adapter/src/index.ts:514-522`, `packages/robotics-adapter/src/capability-evidence.ts:117-148`; no probe, `packages/robotics-adapter/src/capability-evidence.ts:169-181`; the receipt fallback, `packages/robotics-adapter/src/capability-evidence.ts:183-201`; a smoke result passes when the call returns, `packages/robotics-adapter/src/index.ts:761-784`; the motion rule, `packages/robotics-adapter/src/capability-evidence.ts:151-157`.

</details>

## Gate a release on the check

The kit CLI loads a module, calls the export you name (default `default`) with `{ args, cwd, env }`, and runs the kit options it returns. It has no read-only flag of its own, so make the module's default export the read-only check and name the full check explicitly. [Cookbook 68](../../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md)'s module:

<!-- include: examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs#L17-L30 -->
```js
function kitOptions(mode, env) {
  const { log, ...bindingOptions } = createRobotClients({ logFile: env.ROBOT_COMMAND_LOG });
  return createOmegaRos2RoboticsProviderConformanceKitOptions({
    ...ROBOT, bindingOptions, ...transportProbes(bindingOptions), ...capabilityProbes(bindingOptions), ...mode
  });
}

export default function readOnly({ env }) {
  return kitOptions(READ_ONLY, env);
}

export function simulator({ env }) {
  return kitOptions(SIMULATOR, env);
}
```

<!-- output-of: node packages/robotics-adapter/dist/cli.js run examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs --allow-failed -->
```text
Robotics provider kit: unverified
Adapter: turtlebot4
Provider: ros2
Ready: no
Not verified: capability_probe:actionGoal, capability_probe:emergencyStop
```

<!-- output-of: node packages/robotics-adapter/dist/cli.js run examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs --export simulator -->
```text
Robotics provider kit: passed
Adapter: turtlebot4
Provider: ros2
Ready: yes
```

The CLI exits 0 only when the kit is ready, unless you pass `--allow-failed`. `--out`, `--report-out`, `--release-evidence-out`, `--proof-out` and `--summary-out` write the result, report, evidence, receipt and summary as JSON, and `--json` prints the run. Then hand the evidence to the release. Cookbook 68's test runs these commands in a directory that holds the release's `omega.agent.json`:

<!-- verified-by: examples/cookbook/68-ros2-robot-safe-conformance/index.test.mjs -->
```bash
node packages/robotics-adapter/dist/cli.js run examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs --export simulator \
  --release-evidence-out robotics.evidence.json --report-out robotics.report.json
node packages/cli/dist/index.js release create --spec omega.agent.json --store releases.json \
  --robotics-provider-conformance robotics.evidence.json --require-robotics-provider-ready --json
node packages/cli/dist/index.js release promote <releaseId> --store releases.json --environment production
```

`--require-robotics-provider-ready` makes the `robotics_provider` gate required. Evidence from the read-only check fails it: the release is recorded as `blocked`, and `release promote` refuses it and exits 1. Evidence from the full check passes it. Without the flag, the gate is not required, so read-only evidence does not block a release.

<details><summary>Source</summary>

The kit CLI: exports, flags, files and exit code (`packages/robotics-adapter/src/cli.ts:43-154`). The release flags (`packages/cli/src/release-command.ts:2480-2493`, `packages/cli/src/release-command.ts:3971-3979`). Cookbook 68's test runs both checks through both CLIs and asserts the release status and the promote exit code.

</details>

## An agent that can look but not touch

The robotics packages create no tools. Give an agent tools over the clients it may use, and nothing else:

<!-- include: examples/cookbook/68-ros2-robot-safe-conformance/index.mjs#L172-L191 -->
```js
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
```

A model that asks for a tool the agent was not given, such as `navigate_to_pose`, gets back `tool 'navigate_to_pose' is not permitted for agent 'robot-status' (not in its runtime tool allowlist).`, and nothing reaches the robot. When an agent must act, put the action tool behind an [approval](../../components/approvals-and-hitl.md).

<details><summary>Source</summary>

The runtime refuses a tool outside the agent's list (`packages/core/src/runtime.ts:7138-7168`, `packages/core/src/runtime.ts:4901-4914`). Cookbook 68's test has a model ask for `navigate_to_pose` and checks that the robot received nothing.

</details>

## Run it against a real ROS 2 graph

A separate test runs the kit against ROS 2 Jazzy in Docker. The image in `packages/robotics-ros2-provider/test/rosbridge/` runs rosbridge (a WebSocket bridge into ROS 2) and a Python robot node. It publishes `/odom`, serves `/battery_state` and `/emergency_stop`, and runs `/navigate_to_pose`, where each goal step moves the robot 0.5 m. Four rosbridge calls are its clients:

<!-- verified-by: packages/robotics-ros2-provider/src/ros2-rosbridge.docker.test.ts -->
```text title="Not run by CI"
docker build -t omega-ros2-rosbridge:jazzy packages/robotics-ros2-provider/test/rosbridge
docker run -d --name omega-ros2-robot -m 1g -e ROS_DOMAIN_ID=7 -p 127.0.0.1:59090:9090 omega-ros2-rosbridge:jazzy
pnpm --filter ./packages/robotics-ros2-provider exec vitest run src/ros2-rosbridge.docker.test.ts
```

```text title="Captured on 2026-10-24 (ros:jazzy-ros-base-noble, rosbridge)"
read-only: kit unverified, ready false; clients called: read /odom, call /battery_state, read /odom, call /battery_state
full: kit passed, ready true
  descriptor_shape             passed
  transport_binding_projection passed
  protocol_coverage            passed
  capability_coverage          passed
  modality_coverage            passed
  binding_present              passed
  sensor_probe_count           passed
  service_probe_count          passed
  action_probe_count           passed
  emergency_stop_probe_count   passed
  sensor_smoke                 passed
  service_smoke                passed
  action_smoke                 passed
  emergency_stop_smoke         passed
  capability_probe:sensorStream passed
  capability_probe:serviceCall passed
  capability_probe:actionGoal  passed
  capability_probe:emergencyStop passed
  capability_probe:proofReceipt passed
  protocol_probe:ros2          passed
  protocol_probe:dds           passed
  no_secret_values             passed
clients called: read /odom, call /battery_state, goal /navigate_to_pose, stop /emergency_stop, read /odom, call /battery_state, goal /navigate_to_pose, stop /emergency_stop
odometry x moved from 0 to 3; emergency stops counted by the robot: 2
```

The first line, the read-only check: the robot did not move. `clients called` lines log the smoke step's calls, then the flag probes'; the `ros2` and `dds` probes read `/odom` directly. The full check sent two three-step goals and two stops; only the last line is the robot's: it moved 3 m and counted both stops. A third test sends a goal to an action no node serves: `action_smoke` fails and the kit is not ready.

On your robot, you need rosbridge or rclnodejs on its network, the robot's `ROS_DOMAIN_ID`, your real topic, service and action names, and a simulator or a safe robot for the full check.

<details><summary>Source</summary>

The test and its rosbridge client are `packages/robotics-ros2-provider/src/ros2-rosbridge.docker.test.ts`; the robot node is `packages/robotics-ros2-provider/test/rosbridge/robot_node.py`.

</details>

## Robots that are not on ROS 2

`@omega/robotics-adapter` is the same kit without the ROS 2 defaults:

- `createOmegaRoboticsProviderAdapter` describes the robot with the protocols and capabilities you declare;
- its `createBinding` takes probes directly;
- `runOmegaRoboticsProviderConformanceKit` runs the kit with the requirements you choose.

`runOmegaRoboticsAdapterConformance` returns the report alone. The ROS 2 provider is built on this package. [The adapter's options](ros2-options.md#omegarobotics-adapter) have a tested example.

## Options

[ROS 2 options](ros2-options.md) documents every field with its default and a tested example:

| Type | Taken by | Configures |
| --- | --- | --- |
| [`OmegaRos2RoboticsProviderConfig`](ros2-options.md#omegaros2roboticsproviderconfig) | `createOmegaRos2RoboticsProvider`, the kit | the robot's identity, protocols, modalities, capabilities and requirements |
| [`OmegaRos2RoboticsBindingOptions`](ros2-options.md#omegaros2roboticsbindingoptions) | `provider.createBinding`, the kit's `bindingOptions` | the clients, and the binding's id, encodings and labels |
| [Clients](ros2-options.md#clients) | the binding | each sensor subscription, service, action and emergency stop |
| [`OmegaRos2RoboticsProviderConformanceKitOptions`](ros2-options.md#omegaros2roboticsproviderconformancekitoptions) | `runOmegaRos2RoboticsProviderConformanceKit` | requirements, minimums, the smoke step, secrets and the evidence |
| [`OmegaRoboticsAdapterSmokeOptions`](ros2-options.md#omegaroboticsadaptersmokeoptions) | the kit's `smoke` | which probes run |
| [`OmegaRoboticsTransportDescriptorProjectionInput`](ros2-options.md#omegaroboticstransportdescriptorprojectioninput) | `runOmegaRoboticsAdapterConformance`, a provider adapter's `descriptor` | a robot descriptor written by hand, and the transport binding projected from it |

## How it behaves under failure

| Failure | What happens |
| --- | --- |
| A probe throws | Its smoke result is `failed` with the error message, its kind's smoke gate fails, and the other probes still run. |
| Fewer probes than a minimum | That kind's count gate fails. |
| A declared protocol, capability or modality is missing | Its coverage gate fails. |
| A value in `forbiddenSubstrings` appears in the report | `no_secret_values` fails, and the value is replaced with `[redacted]`. |
| The kit is not ready | The kit CLI writes its files, then exits 1; `--allow-failed` makes it exit 0. |
| A required gate did not pass | `omega release create` records the release as `blocked` and exits 1; `omega release promote` exits 1 too. |

<details><summary>Source</summary>

Probes and gates (`packages/robotics-adapter/src/index.ts:707-784`, `packages/robotics-adapter/src/index.ts:888-932`); the redaction (`packages/robotics-adapter/src/index.ts:1021-1040`); the CLI exit code (`packages/robotics-adapter/src/cli.ts:66`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The read-only check still calls every service. List only side-effect-free services in `serviceProbeIds`.
> - Probe output is redacted by field name and by known token shapes; a secret in any other form is caught only when you list it in `forbiddenSubstrings`.
> - `release create` checks the evidence file's sha256 digest but does not re-run the kit. See [Known issues](../../help/known-issues.md#evidence-is-checked-for-edits-not-re-run).
> - No ROS 2 system or robot is part of CI: the examples use stand-in clients. The kit has been run against a real ROS 2 Jazzy graph by hand ([Run it against a real ROS 2 graph](#run-it-against-a-real-ros-2-graph)), not against a physical robot.

## Related

<!-- cards -->
- [Cookbook 68](../../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md): both checks through both CLIs, the release gate, and a status agent that cannot move the robot.
- [Release gates](../../production/release-gates.md): release records, required gates and promotion in CI.
- [Approvals and human review](../../components/approvals-and-hitl.md): put an action tool behind a person.
- [ROS 2 options](ros2-options.md): every field, with a tested example.
<!-- /cards -->
