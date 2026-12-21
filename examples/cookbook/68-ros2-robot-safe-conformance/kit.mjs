/**
 * The conformance kit module for cookbook 68, loaded by the robotics provider kit CLI:
 *
 *     node packages/robotics-adapter/dist/cli.js run examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs \
 *       --release-evidence-out robotics.evidence.json --allow-failed
 *     node packages/robotics-adapter/dist/cli.js run examples/cookbook/68-ros2-robot-safe-conformance/kit.mjs \
 *       --export simulator --release-evidence-out robotics.evidence.json
 *
 * The CLI runs whatever smoke options the chosen export returns. The default export is the read-only
 * check, so running this module without --export never sends a goal or triggers the e-stop. Point
 * `simulator` at a simulator, never at a robot that can move. ROBOT_COMMAND_LOG, when set, is a JSONL
 * file that receives every command the fake clients get.
 */
import { createOmegaRos2RoboticsProviderConformanceKitOptions } from "@future-agi/omega-robotics-ros2-provider";
import { READ_ONLY, ROBOT, SIMULATOR, capabilityProbes, createRobotClients, transportProbes } from "./index.mjs";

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
