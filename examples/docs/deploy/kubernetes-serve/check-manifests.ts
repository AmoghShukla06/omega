/**
 * Static validation of the single-replica `omega serve` Kubernetes manifests against the serving
 * container contract and the keyless `support-bot` sample.
 *   node --import tsx examples/docs/deploy/kubernetes-serve/check-manifests.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const MANIFEST_DIR = "examples/docs/deploy/kubernetes-serve";
export const SUPPORT_BOT_DIR = "examples/docs/deploy/omega-deploy/support-bot";

export interface ManifestSummary {
  namespace: string;
  pvcName: string;
  storageRequest: string;
  deploymentName: string;
  replicas: string;
  strategyType: string;
  terminationGracePeriodSeconds: string;
  runAsUser: string;
  runAsGroup: string;
  fsGroup: string;
  image: string;
  imagePullPolicy: string;
  containerPort: string;
  secretName: string;
  secretKey: string;
  tokenEnvName: string;
  mountPath: string;
  probePathCount: number;
  serviceName: string;
  servicePort: string;
  serviceTargetPort: string;
  supportBotModel: string;
  supportBotEntry: string;
  lines: string[];
}

export function read(repoRelativePath: string): string {
  return readFileSync(join(REPO, repoRelativePath), "utf8");
}

function capture(source: string, pattern: RegExp, label: string): string {
  const match = pattern.exec(source);
  if (!match?.[1]) throw new Error(`missing ${label}`);
  return match[1];
}

export function inspectManifests(): ManifestSummary {
  const ns = read(`${MANIFEST_DIR}/00-namespace.yaml`);
  const pvc = read(`${MANIFEST_DIR}/10-pvc.yaml`);
  const deployment = read(`${MANIFEST_DIR}/20-deployment.yaml`);
  const service = read(`${MANIFEST_DIR}/30-service.yaml`);

  const dockerfile = read("packages/agent-server/src/deploy/dockerfile.ts");
  const tokenSource = read("packages/agent-server/src/serve/token.ts");
  const studioJson = JSON.parse(read(`${SUPPORT_BOT_DIR}/omega.studio.json`)) as {
    name: string;
    entries: Array<{ id: string }>;
  };
  const agentSource = read(`${SUPPORT_BOT_DIR}/agent.ts`);

  const expectedPort = capture(
    dockerfile,
    /export const SERVE_CONTAINER_PORT = (\d+);/,
    "SERVE_CONTAINER_PORT",
  );
  const expectedDataDir = capture(
    dockerfile,
    /export const DATA_DIR_IN_IMAGE = "([^"]+)";/,
    "DATA_DIR_IN_IMAGE",
  );
  const expectedTokenEnv = capture(
    tokenSource,
    /export const SERVE_TOKEN_ENV = "([A-Z_]+)";/,
    "SERVE_TOKEN_ENV",
  );

  const namespace = capture(ns, /kind:\s*Namespace[\s\S]*?name:\s*(\S+)/, "namespace name");
  const pvcName = capture(pvc, /kind:\s*PersistentVolumeClaim[\s\S]*?name:\s*(\S+)/, "PVC name");
  const storageRequest = capture(pvc, /storage:\s*(\S+)/, "PVC storage request");
  const deploymentName = capture(
    deployment,
    /kind:\s*Deployment[\s\S]*?name:\s*(\S+)/,
    "Deployment name",
  );
  const replicas = capture(deployment, /replicas:\s*(\d+)/, "Deployment replicas");
  const strategyType = capture(
    deployment,
    /strategy:\s*\n\s+type:\s*(\S+)/,
    "Deployment strategy.type",
  );
  const terminationGracePeriodSeconds = capture(
    deployment,
    /terminationGracePeriodSeconds:\s*(\d+)/,
    "terminationGracePeriodSeconds",
  );
  const runAsUser = capture(deployment, /runAsUser:\s*(\d+)/, "runAsUser");
  const runAsGroup = capture(deployment, /runAsGroup:\s*(\d+)/, "runAsGroup");
  const fsGroup = capture(deployment, /fsGroup:\s*(\d+)/, "fsGroup");
  const image = capture(deployment, /image:\s*(\S+)/, "container image");
  const imagePullPolicy = capture(deployment, /imagePullPolicy:\s*(\S+)/, "imagePullPolicy");
  const containerPort = capture(deployment, /containerPort:\s*(\d+)/, "containerPort");
  const tokenEnvName = capture(deployment, /- name:\s*([A-Z_]+)\s*\n\s+valueFrom:/, "token env");
  const secretName = capture(deployment, /secretKeyRef:\s*\n\s+name:\s*(\S+)/, "secretKeyRef.name");
  const secretKey = capture(
    deployment,
    /secretKeyRef:\s*\n\s+name:\s*\S+\s*\n\s+key:\s*(\S+)/,
    "secretKeyRef.key",
  );
  const mountPath = capture(deployment, /mountPath:\s*(\S+)/, "volume mountPath");
  const probePathCount = (deployment.match(/path:\s*\/health\b/g) ?? []).length;

  const serviceName = capture(service, /kind:\s*Service[\s\S]*?name:\s*(\S+)/, "Service name");
  const servicePort = capture(service, /\bport:\s*(\d+)/, "Service port");
  const serviceTargetPort = capture(service, /\btargetPort:\s*(\d+)/, "Service targetPort");

  const supportBotModel = capture(agentSource, /model:\s*"([^"]+)"/, "support-bot model");
  const supportBotEntry = studioJson.entries[0]?.id ?? "";

  if (containerPort !== expectedPort) {
    throw new Error(`containerPort ${containerPort} != expected ${expectedPort}`);
  }
  if (mountPath !== expectedDataDir) {
    throw new Error(`mountPath ${mountPath} != expected ${expectedDataDir}`);
  }
  if (tokenEnvName !== expectedTokenEnv) {
    throw new Error(`token env ${tokenEnvName} != expected ${expectedTokenEnv}`);
  }

  const lines = [
    `Namespace ${namespace}: PVC ${pvcName} (${storageRequest})`,
    `Deployment ${deploymentName}: ${replicas} replica, strategy ${strategyType}, image ${image} (${imagePullPolicy})`,
    `  securityContext: runAsUser=${runAsUser} runAsGroup=${runAsGroup} fsGroup=${fsGroup}`,
    `  env ${tokenEnvName} from Secret ${secretName} key ${secretKey}`,
    `  probes on /health: ${probePathCount}; volume mount ${mountPath}`,
    `Service ${serviceName}: port ${servicePort} -> targetPort ${serviceTargetPort}`,
    `Sample ${studioJson.name}: entry ${supportBotEntry} on keyless model ${supportBotModel}`,
  ];

  return {
    namespace,
    pvcName,
    storageRequest,
    deploymentName,
    replicas,
    strategyType,
    terminationGracePeriodSeconds,
    runAsUser,
    runAsGroup,
    fsGroup,
    image,
    imagePullPolicy,
    containerPort,
    secretName,
    secretKey,
    tokenEnvName,
    mountPath,
    probePathCount,
    serviceName,
    servicePort,
    serviceTargetPort,
    supportBotModel,
    supportBotEntry,
    lines,
  };
}

export async function main(): Promise<ManifestSummary> {
  const summary = inspectManifests();
  for (const line of summary.lines) console.log(line);
  return summary;
}

if (process.argv[1] === import.meta.filename) await main();
