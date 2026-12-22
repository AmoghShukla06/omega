// The control-plane branch of omega deploy; keep the create-only credential out of all printed views.
import { randomUUID } from "node:crypto";
import {
  controlPlaneRedirectFetch,
  ControlPlaneRedirectError,
} from "./deploy-control-plane-fetch.js";
import { remoteStatusCommand } from "./deploy-connection-output.js";
import {
  bundleProject,
  controlPlaneBase,
  ControlPlaneError,
  deployToControlPlane,
} from "@omega/agent-server";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { controlPlaneTokenStore } from "./deploy-control-plane-token.js";
import {
  deploymentDisplayStatus,
  deploymentEndpointLines,
  deploymentStatusText,
  deploymentUrlText,
  terminalText,
} from "./deploy-endpoint-output.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js";
import { controlPlaneProjectEnvironment } from "./deploy-project-env.js";
import { wrongRegionMessage } from "./deploy-region.js";
import { PLATFORM_UNSAFE_TOKEN, platformSession } from "./deploy-platform.js";

const failureNotes = new WeakMap<object, string>();
const sentKeysNotes = new WeakMap<object, string>();
/** A failed create's one line naming the secret KEYS that were sent with it (never a value), if any were. */
export function controlPlaneSentKeysNote(error: unknown): string | undefined {
  return error !== null && typeof error === "object" ? sentKeysNotes.get(error) : undefined;
}
export function controlPlaneFailureNote(error: unknown): string | undefined {
  return error !== null && typeof error === "object" ? failureNotes.get(error) : undefined;
}

export async function deployControlPlaneCommand(
  parsed: DeployArgs,
  root: string,
  name: string,
  timeoutSeconds: number,
  io: DeployCommandIo,
  output: DeployOutputRedactor = createDeployOutputRedactor(),
): Promise<void> {
  const base = regExpReplace(controlPlaneBase(parsed.controlPlane!).href, /\/+$/, "");
  // The project's own environment (langgraph.json env), before anything is read or requested: a refusal here names no value,
  // and its keys line is printed before the first request. Its secret values travel only in the create request's `secrets`.
  const projectEnv = controlPlaneProjectEnvironment(root, base, {
    settings: parsed.env,
    secretRefs: parsed.secrets,
    noProjectEnv: parsed.noProjectEnv === true,
  });
  for (const value of Object.values(projectEnv.secrets)) output.remember(value);
  for (const line of projectEnv.notices) io.printError(output.text(line));
  const sentKeys = Object.keys(projectEnv.secrets);
  let createSent = false;
  const platform = platformSession(parsed, io, output); // a platform deploy keeps no token, so it never opens (or creates) the token store
  const store =
    platform === undefined ? controlPlaneTokenStore(root, parsed.controlPlane!, name) : undefined;
  const credentials =
    platform === undefined
      ? controlPlaneCommandCredentials(store!, parsed.tokenFile, io.env)
      : { token: platform.token, authenticationFile: undefined, selected: undefined };
  const token = credentials.token;
  output.remember(token);
  if (credentials.selected !== undefined) output.remember(credentials.selected.token);
  io.onDeploy?.({ phase: "bundling" });
  const buildOverrides = ownField(parsed, "buildOverrides");
  const bundle =
    buildOverrides === undefined ? bundleProject(root) : bundleProject(root, { buildOverrides });
  const boundedFetch = controlPlaneRedirectFetch(base, platform?.fetch, {
    refuseRedirectsWithBody: sentKeys.length > 0,
  });
  let redirectFailure: ControlPlaneRedirectError | undefined;
  let tokenFile: string | null = null;
  let issued: { accessToken: string; id: string | undefined } | undefined;
  let deploymentId: string | undefined;
  let selectedId: string | undefined;
  let identityVerified = true;
  if (!parsed.json)
    io.print(
      output.text(
        `Deploying ${name} to ${parsed.controlPlane} (${bundle.files.length} files, sha256 ${bundle.sha256.slice(0, 12)})`,
      ),
    );
  try {
    const region = ownField(parsed, "region");
    const size = ownField(parsed, "size");
    const view = await deployToControlPlane({
      ...(region === undefined ? {} : { region }),
      ...(size === undefined ? {} : { size }),
      refusalMessage: (body) =>
        wrongRegionMessage(body, token, [
          ...Object.values(projectEnv.secrets),
          ...(credentials.selected === undefined ? [] : [credentials.selected.token]),
        ]),
      ...(parsed.imageUri === undefined ? {} : { image: parsed.imageUri }),
      ...(parsed.imageCredential === undefined ? {} : { imageCredential: parsed.imageCredential }),
      baseUrl: base,
      token,
      name,
      bundle,
      env: projectEnv.settings,
      secretRefs: parsed.secrets,
      studio: parsed.studio,
      ...(sentKeys.length === 0 ? {} : { secrets: projectEnv.secrets }),
      fetch: async (url, init) => {
        if (init.method === "POST") createSent = true;
        try {
          return await boundedFetch(url, init);
        } catch (error) {
          // The shared deploy caller wraps transport exceptions; retain this typed, value-free refusal.
          if (error instanceof ControlPlaneRedirectError) redirectFailure = error;
          throw error;
        }
      },
      timeoutMs: timeoutSeconds * 1000,
      onAccessToken: (accessToken, id) => {
        issued = undefined;
        // A platform deploy saves no deployment token, here or anywhere: refuse one that holds a registered secret, else only redact it.
        if (platform !== undefined) {
          if (output.text(accessToken) !== accessToken) throw new Error(PLATFORM_UNSAFE_TOKEN);
          output.remember(accessToken);
          return;
        }
        const distinct =
          accessToken.length > 0 &&
          !accessToken.includes(token) &&
          output.text(accessToken) === accessToken;
        output.remember(accessToken);
        if (accessToken.includes(token)) throw new Error("Deployment access token is unsafe.");
        // Even a malformed create response must not discard its one-time token. An unknown id uses
        // a unique recovery slot, never another deployment's credential, and is reported on failure.
        const storageId = id === undefined || id === "" ? `unidentified-${randomUUID()}` : id;
        try {
          tokenFile = store!.save(accessToken, storageId);
          if (distinct) issued = { accessToken, id };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          const errno =
            typeof code === "string" && regExpTest(/^E[A-Z0-9_]+$/, code) ? code : "UNKNOWN";
          throw new Error(
            `Deployment was created (id ${JSON.stringify(id ?? "unknown")}, name ${JSON.stringify(name)}), ` +
              `but its one-time access token could not be saved to ${store!.file(storageId)} (errno ${errno}). ` +
              rotationAdvice(base, id),
          );
        }
      },
      onStatus: (item) => {
        if (item.status === "queued" || item.status === "building")
          io.onDeploy?.({ phase: "building" });
        else if (item.status === "deploying") io.onDeploy?.({ phase: "starting" });
        deploymentId = item.id;
        selectedId ??= item.id;
        if (item.id !== selectedId || item.name !== name) identityVerified = false;
        if (!parsed.json)
          io.print(
            output.text(
              `  revision ${item.revision}: ${deploymentStatusText(item)}${item.message === null ? "" : ` (${terminalText(output.text(item.message))})`}`,
            ),
          );
      },
    });
    // Trusted callbacks carry no diagnostics, management credential, or credential-bearing URL.
    if (
      identityVerified &&
      view.id === selectedId &&
      view.name === name &&
      view.status === "live"
    ) {
      io.onDeploy?.({ phase: "health" });
      if (typeof view.url === "string") {
        try {
          if (
            output.text(view.url) === view.url &&
            output.text(decodeURIComponent(view.url)) === decodeURIComponent(view.url)
          )
            io.onDeploy?.({ url: view.url });
        } catch {
          /* An invalid encoded address is not a usable result link. */
        }
      }
      if (issued?.id === view.id) io.onDeploy?.({ accessToken: issued.accessToken });
    }
    const recovery =
      platform !== undefined
        ? { tokenFile: null, note: "", legacyTokenCandidate: undefined }
        : tokenFile === null
          ? completedControlPlaneTokenRecovery(
              store!,
              view.id,
              credentials.selected,
              identityVerified && view.id === selectedId && view.name === name,
            )
          : { tokenFile, note: "", legacyTokenCandidate: undefined };
    const availableTokenFile = recovery.tokenFile;
    const tokenNotice =
      tokenFile === null && platform === undefined
        ? "No new access token was returned. Any existing token file for this deployment is unchanged. Check your control plane's token-rotation instructions before requesting a new token." +
          recovery.note
        : undefined;
    if (parsed.json)
      io.print(
        JSON.stringify(
          output.value({
            ...view,
            displayStatus: deploymentDisplayStatus(view),
            tokenFile: availableTokenFile,
            ...(recovery.legacyTokenCandidate === undefined
              ? {}
              : { legacyTokenCandidate: recovery.legacyTokenCandidate }),
            ...(tokenNotice === undefined ? {} : { tokenNotice }),
          }),
          null,
          2,
        ),
      );
    else {
      io.print(
        output.text(
          `Deployed ${view.name} revision ${view.revision}: ${deploymentStatusText(view)}`,
        ),
      );
      io.print(output.text(`  URL             ${deploymentUrlText(view)}`));
      for (const line of deploymentEndpointLines(output.value(view))) io.print(output.text(line));
      if (availableTokenFile !== null)
        io.print(
          output.text(
            `  Token file      ${availableTokenFile} (${tokenFile === null ? "existing; not changed; " : ""}send its contents as Authorization: Bearer)`,
          ),
        );
      if (recovery.legacyTokenCandidate !== undefined)
        io.print(
          output.text(
            `  Legacy token candidate  ${recovery.legacyTokenCandidate}. Verify its intended origin and deployment, then rerun omega deploy for that origin/project with --token-file ${recovery.legacyTokenCandidate}. For a deployment-access token, supply separate management authentication through OMEGA_CONTROL_PLANE_TOKEN.`,
          ),
        );
      if (view.studioUrl !== null) io.print(output.text(`  Open in Studio  ${view.studioUrl}`));
      // Names only, from the create answer; an empty list means the deploy replaced the earlier secrets with none.
      const stored = view.secretsStored;
      if (stored !== undefined)
        io.print(
          output.text(
            `  Secrets stored  ${stored.length === 0 ? "none (earlier secrets removed)" : stored.join(", ")}`,
          ),
        );
      if (view.status === "live" && sentControlPlaneSettings(root))
        for (const line of await buildNoticeLines(base, token, view, platform?.fetch))
          io.print(output.text(terminalText(line)));
      if (tokenNotice !== undefined) io.print(output.text(`  ${tokenNotice}`));
    }
  } catch (caught) {
    let error = redirectFailure ?? (caught instanceof Error ? caught : new Error(String(caught)));
    if (
      error instanceof ControlPlaneError &&
      ownField(error, "timedOut") === true &&
      error.deployment !== undefined &&
      ["queued", "building", "deploying"].includes(error.deployment.status)
    ) {
      error = new ControlPlaneError(
        `Deployment ${name} is still ${error.deployment.status} after ${timeoutSeconds} s. Check it with: ` +
          (platform?.statusCommand(name) ??
            remoteStatusCommand(parsed.controlPlane!, credentials.authenticationFile, name)),
        ownField(error, "status"),
        error.deployment,
        true,
      );
    }
    if (createSent && sentKeys.length > 0 && deploymentId === undefined)
      sentKeysNotes.set(error, `secrets sent with the request: ${sentKeys.join(", ")}`);
    // A failed build, timeout or later GET must not discard the only copy of the credential.
    if (tokenFile !== null)
      failureNotes.set(error, output.text(`Deployment access token saved to ${tokenFile}.`));
    else {
      const id =
        error instanceof ControlPlaneError ? (error.deployment?.id ?? deploymentId) : deploymentId;
      if (id !== undefined && store !== undefined) {
        const note = controlPlaneRecoveryFailureNote(store, id);
        if (note !== undefined) failureNotes.set(error, output.text(note));
      }
    }
    throw error;
  }
}

function rotationAdvice(base: string, id: string | undefined): string {
  return (
    "If you need a new token, use the deployment UI" +
    (id === undefined || id === ""
      ? ""
      : ` or POST ${base}/workspace/deployments/${encodeURIComponent(id)}/access-token`) +
    " if your control plane supports rotation. Check your control plane's token-rotation instructions before requesting a new token."
  );
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import {
  createDeployOutputRedactor,
  type DeployOutputRedactor,
} from "./deploy-connection-output.js";

// Imported last (imports are hoisted)
import {
  completedControlPlaneTokenRecovery,
  controlPlaneCommandCredentials,
  controlPlaneRecoveryFailureNote,
} from "./deploy-token-recovery.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { readBuildNotices } from "./deploy-build-notices.js";
import type { DeploymentClientOptions } from "@omega/agent-server";

/** The control plane's build notices for a live revision, as lines to print. */
async function buildNoticeLines(
  base: string,
  token: string,
  view: { readonly id: string; readonly revision: number },
  fetch: DeploymentClientOptions["fetch"],
): Promise<string[]> {
  // The client refuses redirects itself; the route-bounded fetch above only knows the deployments routes, not the log stream.
  const notices = await readBuildNotices(
    { baseUrl: base, token, ...(fetch === undefined ? {} : { fetch }) },
    view,
  );
  // A log that cannot be read adds nothing here: the deploy itself succeeded, and `omega deploy logs --build` still shows the notices.
  return notices.lines.map((line) => `  ${line}`);
}

/**
 * Whether the project's langgraph.json carries a setting this CLI let through because the control plane translates it. Only then does
 * the deploy read the build log for notices, so every other deploy still makes exactly the requests it made before.
 */
function sentControlPlaneSettings(root: string): boolean {
  try {
    const raw: unknown = JSON.parse(readFileSync(path.join(root, "langgraph.json"), "utf8"));
    return (
      raw !== null &&
      typeof raw === "object" &&
      ["env", "node_version", "image_distro"].some((key) => Object.hasOwn(raw, key))
    );
  } catch {
    return false;
  }
}
import { readFileSync } from "node:fs";
import path from "node:path";
