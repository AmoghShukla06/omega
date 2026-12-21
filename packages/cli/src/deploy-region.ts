import { controlPlaneBase } from "@omega/agent-server";
import { displayText } from "./display-cut.js";
import { ownField, regExpTest, splitLiteral } from "./own-fields.js";

const MAP = "OMEGA_DEPLOY_REGION_ENDPOINTS";
const regionName = (value: string) => regExpTest(/^[a-z]{2,8}$/, value) && !regExpTest(/\s/, value);
export class RegionUsageError extends Error {}
/** Validate the entire trusted map before selecting an endpoint; never infer one from a server referral. */
export function regionalControlPlane(region: string | undefined, explicit: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (region !== undefined && !regionName(region)) throw new RegionUsageError("region must be a lowercase region name.");
  const raw = ownField(env, MAP);
  let endpoints: Record<string, string> = {};
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      for (const [name, value] of Object.entries(parsed)) {
        if (!regionName(name) || typeof value !== "string" || regExpTest(/[\s\\?#]/, value) || regExpTest(/^https?:\/\/[^/]*@/i, value) || !regExpTest(/^https?:\/\/[^/]/i, value)) throw new Error();
        const url = new URL(value);
        if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))) throw new Error();
      }
      endpoints = parsed as Record<string, string>;
    } catch { throw new Error(`${MAP} must be a JSON object of lowercase region names and HTTPS endpoints (HTTP only for loopback), without credentials, query, fragment or whitespace.`); }
  }
  if (region === undefined) return explicit;
  const endpoint = ownField(endpoints, region);
  if (endpoint === undefined) throw new Error(`Add region ${region} to ${MAP} with its control-plane endpoint before deploying.`);
  if (explicit !== undefined && controlPlaneBase(explicit).href !== controlPlaneBase(endpoint).href) throw new Error("--control-plane must match the endpoint selected by --region.");
  return endpoint;
}
/** Only collection/detail GETs carry the assertion; health, logs and mutation URLs are unchanged. */
export function regionalReadUrl(url: string, method: string | undefined, region: string | undefined): string {
  return region !== undefined && method === "GET" && regExpTest(/\/workspace\/deployments(?:\/[^/?]+)?$/, url) ? `${url}?region=${encodeURIComponent(region)}` : url;
}
/** Opt-in diagnostic decoder: callers still apply their invocation's credential redactor. */
export function wrongRegionMessage(body: unknown, token: string, remembered: readonly string[] = []): string | undefined {
  const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
  const error = field(body, "error"), detail = field(error, "detail"), message = field(error, "message");
  // The control plane's own refusal of the bundle (a langgraph.json key it does not accept, for one): shown as it wrote it, bounded. r5 (ADDENDUM-4 R1/R2): displayText (display-cut.ts) NORMALISES the message first (C0, C1, DEL, zero-width, soft hyphen and bidi marks deleted, so a value split by them is the value again), THEN masks registered values and the token and `remembered` (project secrets, a selected saved token: not registered, r4 F1) WHOLE, THEN cuts at 1000 and drops a trailing start; splitLiteral then runs on that normalised text and nothing later deletes a character. The wrong_region text goes through the same helper (no cut).
  if (field(error, "code") === "bundle_invalid" && typeof message === "string") return splitLiteral(`The control plane refused the bundle (400, bundle_invalid): ${displayText(message, { max: 1000, remembered: [token, ...remembered] })}`, token).join("[redacted]");
  // The control plane could not resolve a referenced vault secret (missing, unreadable, or refused by its injection policy):
  // show its code and the secret's name, never a value. The message passes through the same normalise-mask-cut helper,
  // so a value the server echoed by mistake is masked like any other registered credential.
  if (field(error, "code") === "secret_unavailable") {
    const named = field(detail, "secretName"), reason = field(detail, "reason");
    const facts = [typeof message === "string" ? message : "A referenced secret could not be resolved.",
      typeof named === "string" && !(typeof message === "string" && message.includes(named)) ? `Secret: ${named}.` : "",
      typeof reason === "string" ? `Reason: ${reason}.` : ""].filter((part) => part !== "").join(" ");
    return splitLiteral(`The control plane refused the deploy (400, secret_unavailable): ${displayText(facts, { max: 1000, remembered: [token, ...remembered] })}`, token).join("[redacted]");
  }
  if (field(error, "code") !== "wrong_region" || typeof message !== "string") return undefined;
  const region = field(detail, "requestedRegion"), endpoint = field(detail, "endpoint");
  return splitLiteral(displayText(`${message} ${typeof endpoint === "string" ? `Set the endpoint for region ${typeof region === "string" ? region : "requested"} to ${endpoint} in ${MAP}.` : `Region ${typeof region === "string" ? region : "requested"} is served elsewhere.`}`, { remembered: [token, ...remembered] }), token).join("[redacted]");
}
