/**
 * @module register
 *
 * Makes `sandbox.mode: "remote"` real. {@link registerHostedSandboxProviders} registers `e2b` and
 * `daytona` with core's remote-sandbox registry, so a spec that says
 * `{ "mode": "remote", "provider": "e2b" }` runs on an E2B machine through `omega run`, the SDK or
 * any other `createSandbox` caller. The policy decides the machine: `network: "none"` blocks it,
 * `network: "egress"` allows only `egressAllowlist`, `image` picks the template or snapshot, `env`
 * is set in the machine and `timeoutMs` bounds each command. `inheritEnv`, `secretEnv` and `root` apply only to the
 * local and docker sandboxes, so a remote policy that sets one is refused, naming it, before any machine is created.
 * The API keys come from the environment (`E2B_API_KEY`, `DAYTONA_API_KEY`) and are never read from the spec.
 */
import { registerRemoteSandboxProvider, type SandboxPolicy } from "@omega/core";
import { createDaytonaSandbox, createE2BSandbox, type HostedSandboxOptions } from "./sandbox.js";
import type { DaytonaOptions } from "./daytona.js";
import type { E2BOptions } from "./e2b.js";
import type { FetchLike } from "./http.js";

const CIDR = /^[0-9a-fA-F:.]+\/\d{1,3}$|^\d{1,3}(\.\d{1,3}){3}$/;

/** Test seam: replaces the HTTP client the services are called with. */
export interface HostedRegistrationOptions {
  readonly fetch?: FetchLike;
  readonly daytonaApiUrl?: string;
  readonly e2bApiUrl?: string;
  readonly e2bEnvdUrl?: (sandboxId: string) => string;
}

/**
 * The E2B options a remote policy asks for. Throws when `egress` has no allow-list, and when the policy sets
 * `inheritEnv`, `secretEnv` or `root`, which apply only to the local and docker sandboxes.
 */
export function e2bOptionsFromPolicy(policy: SandboxPolicy): E2BOptions {
  assertNoHostOnlyFields(policy);
  return {
    ...(ownField(policy, "image") === undefined ? {} : { template: ownField(policy, "image")! }),
    ...(ownField(policy, "env") === undefined ? {} : { env: ownField(policy, "env")! }),
    ...networkOptionsE2B(policy)
  };
}

/**
 * The Daytona options a remote policy asks for. Throws when `egress` has no allow-list, and when the policy sets
 * `inheritEnv`, `secretEnv` or `root`, which apply only to the local and docker sandboxes.
 */
export function daytonaOptionsFromPolicy(policy: SandboxPolicy): DaytonaOptions {
  assertNoHostOnlyFields(policy);
  const options: DaytonaOptions = {
    ...(ownField(policy, "image") === undefined ? {} : { snapshot: ownField(policy, "image")! }),
    ...(ownField(policy, "env") === undefined ? {} : { env: ownField(policy, "env")! })
  };
  if (ownField(policy, "network") === "none") return { ...options, networkBlockAll: true };
  if (ownField(policy, "network") === "egress") {
    const hosts = egressHosts(policy);
    const cidrs = hosts.filter((host) => CIDR.test(host));
    const domains = hosts.filter((host) => !CIDR.test(host));
    return {
      ...options,
      ...(cidrs.length === 0 ? {} : { networkAllowList: cidrs }),
      ...(domains.length === 0 ? {} : { domainAllowList: domains })
    };
  }
  return options;
}

function networkOptionsE2B(policy: SandboxPolicy): E2BOptions {
  if (ownField(policy, "network") === "none") return { allowInternetAccess: false };
  if (ownField(policy, "network") === "egress") return { allowInternetAccess: false, allowOut: egressHosts(policy) };
  return {};
}

/**
 * What each `SandboxPolicy` field that only the local and docker sandboxes apply would ask of a hosted machine, which
 * never gets it (lead ruling 289 Q8, PPOLL-SANDBOX-c). Before, a remote policy that set one ran without it, silently.
 */
const HOST_ONLY_POLICY_FIELDS = {
  inheritEnv: "a hosted machine never gets the host's environment; set the variables it needs in env",
  secretEnv: "a hosted machine never gets host variables; set the variables it needs in env",
  root: "a hosted machine has its own workspace, where every file path resolves, never a folder on the host",
  dockerNetwork: "a hosted machine has its own network namespace; use the provider's network settings instead",
  dockerSocket: "a hosted machine cannot mount this host's Docker socket"
} as const satisfies { readonly [K in keyof SandboxPolicy]?: string };

/**
 * Refuses a remote policy that sets `inheritEnv`, `secretEnv` or `root` (read by core's rule, {@link coreOwnField}:
 * a field only `Object.prototype` holds is absent), with an error that names the field. Both mapping helpers call it.
 * Core's sandbox refuses the same, word for word, before any factory runs (packages/core/src/sandbox-remote.ts).
 */
function assertNoHostOnlyFields(policy: SandboxPolicy): void {
  for (const [field, why] of Object.entries(HOST_ONLY_POLICY_FIELDS) as [keyof typeof HOST_ONLY_POLICY_FIELDS, string][]) {
    if (coreOwnField(policy, field) !== undefined) {
      throw new Error(`Remote sandbox policy sets ${field}, which applies only to mode 'local' or 'docker': ${why}. Remove ${field} from the remote policy.`);
    }
  }
}

function egressHosts(policy: SandboxPolicy): string[] {
  const hosts = (ownField(policy, "egressAllowlist") ?? []).map((host) => host.trim()).filter((host) => host.length > 0);
  if (hosts.length === 0) {
    throw new Error("Remote sandbox network 'egress' needs a non-empty egressAllowlist; 'egress' never means unrestricted network.");
  }
  return hosts;
}

/**
 * Registers the `e2b` and `daytona` remote sandbox providers. Safe to call more than once. Returns a
 * function that removes both registrations.
 */
export function registerHostedSandboxProviders(options: HostedRegistrationOptions = {}): () => void {
  const shared: HostedSandboxOptions = { label: "omega-remote-sandbox" };
  const fetchOption = ownField(options, "fetch") === undefined ? {} : { fetch: ownField(options, "fetch")! }; // as the caller set them
  const removeE2B = registerRemoteSandboxProvider("e2b", (policy) =>
    createE2BSandbox({
      ...shared,
      ...fetchOption,
      ...(ownField(options, "e2bApiUrl") === undefined ? {} : { apiUrl: ownField(options, "e2bApiUrl")! }),
      ...(ownField(options, "e2bEnvdUrl") === undefined ? {} : { envdUrl: ownField(options, "e2bEnvdUrl")! }),
      ...e2bOptionsFromPolicy(policy),
      ...(ownField(policy, "timeoutMs") === undefined ? {} : { defaultTimeoutMs: ownField(policy, "timeoutMs")! })
    })
  );
  const removeDaytona = registerRemoteSandboxProvider("daytona", (policy) =>
    createDaytonaSandbox({
      ...shared,
      ...fetchOption,
      ...(ownField(options, "daytonaApiUrl") === undefined ? {} : { apiUrl: ownField(options, "daytonaApiUrl")! }),
      ...daytonaOptionsFromPolicy(policy),
      ...(ownField(policy, "timeoutMs") === undefined ? {} : { defaultTimeoutMs: ownField(policy, "timeoutMs")! })
    })
  );
  return () => {
    removeE2B();
    removeDaytona();
  };
}
// PPOLL-SANDBOX-b: the remote policy and the registration options as the caller set them.
import { ownField } from "./own-fields.js";

// Lead ruling 455 (L2, PPOLL-SANDBOX-c): the mapping helpers read `inheritEnv`, `secretEnv` and `root` by core's rule,
// the one core's remote sandbox refuses them by (packages/core/src/sandbox-remote.ts, reading with ownField from
// packages/core/src/own-fields.ts), so a direct caller of either helper is refused what core's sandbox refuses. This
// package's ownField differs from core's for a Proxy alone: it reads property descriptors and never asks a `get` trap,
// so a Proxy policy that answered one of the three only through its `get` trap read as unset here, and the helpers
// dropped the field. A package may not import another package's sources and core's index does not export ownField, so
// the rule is copied below, line for line; register-host-only-fields.test.ts pins both helpers' refusal of such a
// Proxy. This block sits after every earlier line, so none of them moves.
const coreHasOwn = Object.hasOwn;
const corePrototypeOf = Object.getPrototypeOf;
const coreObjectPrototype = Object.prototype;

/**
 * Core's `ownField` (packages/core/src/own-fields.ts), line for line: the property `key` as `value` holds it itself or
 * through one of its own prototypes below `Object.prototype` (a class's prototype, an `Object.create` base), read once
 * by property access (`value[key]`, so a getter runs with `value` as `this` and a Proxy's `get` trap answers);
 * `undefined` when only an `Object.prototype` holds it, whose getter then never runs. On a clean `Object.prototype`
 * this is exactly `value[key]`.
 */
function coreOwnField(value: object, key: PropertyKey): unknown {
  if (coreHasOwn(value, key)) return (value as Record<PropertyKey, unknown>)[key];
  for (let holder = corePrototypeOf(value) as object | null; holder !== null; holder = corePrototypeOf(holder) as object | null) {
    if (isCoreObjectPrototype(holder)) return coreHasOwn(holder, key) ? undefined : (value as Record<PropertyKey, unknown>)[key];
    if (coreHasOwn(holder, key)) return (value as Record<PropertyKey, unknown>)[key];
  }
  return (value as Record<PropertyKey, unknown>)[key];
}

/**
 * Core's `isObjectPrototype` (packages/core/src/own-fields.ts), line for line: whether `holder` is an
 * `Object.prototype`, this realm's or another realm's (a `vm` context's), which ends its chain and holds the
 * `Object.prototype` methods itself.
 */
function isCoreObjectPrototype(holder: object): boolean {
  return holder === coreObjectPrototype
    || (corePrototypeOf(holder) === null && coreHasOwn(holder, "isPrototypeOf") && coreHasOwn(holder, "propertyIsEnumerable")
      && coreHasOwn(holder, "__lookupGetter__"));
}
