import {
  createOmegaRealtimeProviderAdapter,
  resolveOmegaRealtimeAdapterCredentials,
} from "@omega/realtime-adapter";
import type {
  OmegaRealtimeAdapterConfig,
  OmegaRealtimeAdapterCredentialResolution,
  OmegaRealtimeAdapterCredentialResolutionOptions,
  OmegaRealtimeAdapterCredentialSpec,
  OmegaRealtimeProviderAdapter,
} from "@omega/realtime-adapter";
import type { JsonObject, OmegaSecretLeasePolicy, OmegaSecretProvider } from "@omega/core";

import { connectOmegaSonioxOmnioSession } from "./session.js";
import type {
  OmegaSonioxOmnioSession,
  OmegaSonioxOmnioSessionOptions,
  OmegaSonioxOmnioSocketFactory,
} from "./session.js";

export {
  connectOmegaSonioxOmnioSession,
  connectSonioxOmnioWebSocket,
  SONIOX_OMNIO_DEFAULT_MODEL,
  SONIOX_OMNIO_WEBSOCKET_URL,
} from "./session.js";
export type {
  OmegaSonioxOmnioCreateFields,
  OmegaSonioxOmnioEnded,
  OmegaSonioxOmnioError,
  OmegaSonioxOmnioEvent,
  OmegaSonioxOmnioFunctionTool,
  OmegaSonioxOmnioInteractionReady,
  OmegaSonioxOmnioPlayback,
  OmegaSonioxOmnioServerMessage,
  OmegaSonioxOmnioSession,
  OmegaSonioxOmnioSessionOptions,
  OmegaSonioxOmnioSocket,
  OmegaSonioxOmnioSocketFactory,
  OmegaSonioxOmnioToolContext,
} from "./session.js";
export { createOmegaRunTracker, createOmegaSonioxOmnioSteeringTools } from "./steering.js";
export type {
  OmegaRunTracker,
  OmegaSonioxOmnioSteeringToolsOptions,
  OmegaSteerableRun,
} from "./steering.js";

/** The provider id when the config names none. */
export const DEFAULT_SONIOX_OMNIO_PROVIDER_ID = "soniox-omnio";
/** The id of the API key credential, and the environment variable it is read from by default. */
export const SONIOX_OMNIO_API_KEY_CREDENTIAL_ID = "soniox-api-key";
/** The environment variable the default credential reads. */
export const SONIOX_OMNIO_API_KEY_ENV = "SONIOX_API_KEY";

/** What `createOmegaSonioxOmnioProvider` takes. Every field is optional. */
export interface OmegaSonioxOmnioProviderConfig {
  readonly id?: string;
  readonly name?: string;
  /** Replaces the default credential: a required `api_key` read from `SONIOX_API_KEY`. Keep the id `soniox-api-key`. */
  readonly credentials?: readonly OmegaRealtimeAdapterCredentialSpec[];
  readonly credentialLeasePolicy?: OmegaSecretLeasePolicy;
  readonly metadata?: JsonObject;
  /** The Interactions WebSocket endpoint. Default `wss://interactions-rt.soniox.com/v1/interactions-websocket`. */
  readonly url?: string;
  /** Opens the socket. Default: Node's global `WebSocket` with the key in the `Authorization` header. */
  readonly connectSocket?: OmegaSonioxOmnioSocketFactory;
}

/** What `provider.connect` takes: the session options, with the key from a credential resolution. */
export interface OmegaSonioxOmnioConnectOptions
  extends Omit<OmegaSonioxOmnioSessionOptions, "apiKey" | "url" | "connectSocket"> {
  /** From `resolveCredentials`. A `blocked` resolution is refused before any connection. */
  readonly credentialResolution: OmegaRealtimeAdapterCredentialResolution;
}

/** A Soniox Omnio provider: the realtime adapter, credential resolution, and server-side connections. */
export interface OmegaSonioxOmnioProvider {
  readonly id: string;
  /** The realtime adapter: its descriptor and credential specs, as for the other realtime providers. */
  readonly adapter: OmegaRealtimeProviderAdapter;
  resolveCredentials(
    provider: OmegaSecretProvider,
    options?: OmegaRealtimeAdapterCredentialResolutionOptions,
  ): Promise<OmegaRealtimeAdapterCredentialResolution>;
  /** Opens a server-side interaction and resolves once Soniox sends `interaction_ready`. */
  connect(options: OmegaSonioxOmnioConnectOptions): Promise<OmegaSonioxOmnioSession>;
}

const DEFAULT_CREDENTIALS: readonly OmegaRealtimeAdapterCredentialSpec[] = [
  {
    id: SONIOX_OMNIO_API_KEY_CREDENTIAL_ID,
    use: "api_key",
    reference: { name: SONIOX_OMNIO_API_KEY_ENV },
    required: true,
  },
];

/** The realtime adapter config of the provider: a server-side WebSocket provider that needs one API key. */
export function createOmegaSonioxOmnioAdapterConfig(
  config: OmegaSonioxOmnioProviderConfig = {},
): OmegaRealtimeAdapterConfig {
  return {
    id: config.id ?? DEFAULT_SONIOX_OMNIO_PROVIDER_ID,
    name: config.name ?? "Soniox Omnio",
    provider: "soniox",
    runtimes: ["server"],
    protocols: ["websocket"],
    // What the server-side WebSocket connection carries: audio both ways, typed text, events and state as data,
    // and interruptions. No video, no browser client (the temporary-key flow), no telephony bridge here.
    capabilities: {
      audio: true,
      text: true,
      data: true,
      duplex: true,
      interruptionSignals: true,
      serverWorkers: true,
      video: false,
      browserClient: false,
      telephony: false,
      recording: false,
      ingress: false,
      egress: false,
      handoff: false,
    },
    credentials: config.credentials ?? DEFAULT_CREDENTIALS,
    ...(config.credentialLeasePolicy !== undefined
      ? { credentialLeasePolicy: config.credentialLeasePolicy }
      : {}),
    metadata: {
      adapterFamily: "interaction-model",
      concreteProviderPackage: "@omega/realtime-soniox-provider",
      ...(config.metadata ?? {}),
    },
  };
}

/** Creates the provider. With no config it reads the key from `SONIOX_API_KEY` and connects to Soniox's endpoint. */
export function createOmegaSonioxOmnioProvider(
  config: OmegaSonioxOmnioProviderConfig = {},
): OmegaSonioxOmnioProvider {
  const adapterConfig = createOmegaSonioxOmnioAdapterConfig(config);
  return {
    id: adapterConfig.id,
    adapter: createOmegaRealtimeProviderAdapter(adapterConfig),
    resolveCredentials(provider, options) {
      return resolveOmegaRealtimeAdapterCredentials(adapterConfig, provider, options);
    },
    connect(options) {
      const { credentialResolution, ...session } = options;
      const apiKey = credentialResolution.values[SONIOX_OMNIO_API_KEY_CREDENTIAL_ID];
      if (credentialResolution.status === "blocked" || apiKey === undefined) {
        return Promise.reject(
          new Error(`Soniox Omnio: credentials are not ready. ${credentialResolution.summary}`),
        );
      }
      return connectOmegaSonioxOmnioSession({
        ...session,
        apiKey,
        ...(Object.hasOwn(config, "url") && config.url !== undefined ? { url: config.url } : {}),
        ...(config.connectSocket !== undefined ? { connectSocket: config.connectSocket } : {}),
      });
    },
  };
}
