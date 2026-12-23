import type { ConnectConfig } from "../../connect/store.js";
import type { ManagedTuiClient } from "./managed-controller.js";

export interface TuiLaunchPrerequisites {
  readonly managedClient: ManagedTuiClient | undefined;
  readonly connectConfig: ConnectConfig | undefined;
}

/** Start independent startup I/O together so a managed health check cannot delay local login loading. */
export async function loadTuiLaunchPrerequisites(
  loadManagedClient: () => Promise<ManagedTuiClient | undefined>,
  loadConnectConfig: () => Promise<ConnectConfig | undefined>,
): Promise<TuiLaunchPrerequisites> {
  const managedClientPromise = loadManagedClient();
  const connectConfigPromise = loadConnectConfig();
  const [managedClient, connectConfig] = await Promise.all([
    managedClientPromise,
    connectConfigPromise,
  ]);
  return { managedClient, connectConfig };
}
