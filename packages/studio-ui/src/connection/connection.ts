// The page's one connection to its own `omega dev`: one concern. It wraps the protocol client, keeps the gate
// state, and turns a failed request into a gate only after asking the server again (GET info), so a gate is the answer
// to a real request. A fetch that reached nothing while the browser reports no network is the offline gate (the
// browser lost its connection; the server may be up), not a stopped server. Views refetch when `epoch` moves.

import { isStudioToken, StudioClient, StudioClientError, withStudioToken, type StudioInfo } from "@omega/studio-protocol/client";
import { isEmbedded } from "./embed.js";
import { gateForFailure, gateForInfo, type GateState, type ServerKind } from "./gate.js";
import { accountOf, setActiveAccount } from "./account.js";
import { SERVE_TOKEN_META } from "./key-facts-copy.js";
import { loadKeyFacts } from "./key-facts-load.js";
import { keyDigest } from "./shared-stream.js";
import { keptFromSlot } from "./token.js";

export type GateListener = (gate: GateState, epoch: number) => void;

/**
 * How long a failure a stream saw waits before the server is asked again. A reload cuts the page's streams before it
 * hides the page (WebKit), and the old page never runs a timer: so a reload asks nothing, a real failure is asked
 * about this much later.
 */
export const REPORT_DELAY_MS = 250;

const browserOffline = () => globalThis.navigator?.onLine === false;

export class StudioConnection {
  private client: StudioClient;
  private current: GateState = { kind: "checking" };
  private generation = 0;
  private probing: Promise<GateState> | undefined;
  /**
   * The key and client that held a ready connection while another key is asked about (useKey): a refusal of that key
   * gives the connection back to them, so a different key does not take over a working page.
   */
  private held: { readonly key: string; readonly client: StudioClient; readonly offered: boolean } | undefined;
  /** A probe answered ready in this page load: a refusal after that is a lost connection, not a page that never had a key. */
  private everReady = false;
  /** The server the last ready answer came from: only omega dev's own key goes in a copied link. */
  private servedBy: StudioInfo["server"]["name"] | undefined;
  /** The page is being left (a reload, a close): a request cut short then says nothing about the server. */
  private leaving = false;
  /** The key the server last answered 401 for, while the page still holds it: on omega dev it signs this tab in as no one. */
  private refused: string | undefined;
  /** The key the server last accepted in this page load: refused afterwards, it is the server's key that changed, not a paste. */
  private accepted: string | undefined;
  private readonly listeners = new Set<GateListener>();
  /** This page's #t= link held a token the page could not take (token.ts linkRefused): the key card says so. */
  linkRefused = false;
  private readonly identityListeners = new Set<() => void>();
  /** A key a printed link offered while this tab's own key holds a ready connection: nothing is sent with it before it is used. */
  private offered: string | undefined;
  private offerRefusalKey: string | undefined;
  private refusalId = 0;
  private readonly offerListeners = new Set<() => void>();

  /**
   * `onRefused` hears the key the server answered 401 for (GET info, asked with that key), so this tab's slot can let go of it
   * (token.ts forgetTokenIf: only while the slot still holds that same key).
   */
  constructor(
    private readonly baseUrl: string, private key: string | undefined, private readonly onKey?: (token: string) => void, private readonly onSignOut?: () => void,
    private readonly onRefused?: (token: string) => void
  ) {
    this.client = this.makeClient();
    // A key this tab signed in with before a reload counts as accepted, so its refusal names the server's key that changed.
    if (keptFromSlot(key)) this.accepted = key;
    this.subscribeIdentity = this.subscribeIdentity.bind(this);
  }

  get gate(): GateState { return this.current; }
  get epoch(): number { return this.generation; }
  get wasReady(): boolean { return this.everReady; }
  get api(): StudioClient { return this.client; }
  /** Whether the page holds a key (a link's key is used at once only by a page that holds none, key-links.ts). */
  get hasKey(): boolean { return this.key !== undefined; }
  /**
   * Whether a link's key may replace the key this page holds without a question: only where omega dev (the server this page
   * last reached) answered 401 for the page's key and the link carries omega dev's own key shape (isStudioToken). A 401 says
   * nothing about the key elsewhere (omega serve answers 401 when the project's authenticate hook fails), so a crafted link
   * there is asked about first (key-links.ts).
   */
  refusedKeyYieldsTo(token: string): boolean {
    return this.key !== undefined && this.key === this.refused && this.servedBy === "omega dev" && isStudioToken(token);
  }
  /** Whether `token` is the key the page holds, without handing the key out. */
  holdsKey(token: string): boolean { return this.key === token; }
  get info(): StudioInfo | undefined { return this.current.kind === "ready" ? this.current.info : undefined; }
  /** The server the last ready answer named (omega dev or omega serve), kept while it does not answer, so the banner names it. */
  get server(): ServerKind | undefined { return this.servedBy === "omega dev" ? "dev" : this.servedBy === "omega serve" ? "serve" : undefined; }
  /** The server refused the key it accepted earlier in this page load (its key changed while the tab was open). */
  get acceptedKeyRefused(): boolean { return this.refused !== undefined && this.refused === this.accepted; }

  /**
   * The name under which this browser's tabs share one server stream of `path` (shared-stream.ts): the same server and
   * the same key make one group; a tab with another key is another group, so its own refusal still reaches it.
   */
  streamGroup(path: string): string {
    return `omega-studio ${path} ${this.baseUrl} ${keyDigest(this.key ?? "")}`;
  }

  /**
   * Whether a link this page builds carries its key: only omega dev's own (the 43-character key it printed, isStudioToken) on a
   * page omega dev answered, standalone. An app key, omega serve's token, a key no server has answered for yet, or a framed
   * page's key (in this page's memory only, even once handed over) stays out of every copied or shared link.
   */
  get linkCarriesKey(): boolean {
    // A ready server that does not name itself (an `info` without `server`) answers as omega dev did before it named itself.
    const devAnswered = this.servedBy === "omega dev" || (this.servedBy === undefined && this.current.kind === "ready");
    return this.key !== undefined && isStudioToken(this.key) && devAnswered && !isEmbedded();
  }

  /**
   * A link that opens `hash` (a route's `#/…`) in another tab of this server. omega dev's own key goes in the fragment as
   * omega dev prints its link (`#t=<key>&/…`, taken out of the address bar at once, token.ts); with any other key
   * (linkCarriesKey) the plain route, so whoever opens it signs in with a key of their own.
   */
  pageLink(hash: string): string {
    const route = hash.startsWith("#") ? hash.slice(1) : hash;
    return this.linkCarriesKey ? `${this.baseUrl}/#t=${this.key!}&${route}` : `${this.baseUrl}/#${route}`;
  }

  subscribe(listener: GateListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The key a link offered that waits for the person (acceptOffer or declineOffer), or undefined. */
  get offer(): string | undefined { return this.offered; }

  /**
   * A key from a printed link opened in this tab. The tab's own key, or any key while the page is not ready (the card's
   * way in), is used at once. Another key while the page is ready asks first: nothing is sent with it, the tab's stored
   * key stays its own (the link's intake wrote the other one), and the offer waits for acceptOffer or declineOffer.
   */
  offerKey(token: string): void {
    if (this.current.kind !== "ready" || this.key === undefined || token === this.key) { void this.useKey(token); return; }
    this.onKey?.(this.key);
    this.setOffer(token);
  }

  /** Uses the offered key: the server is asked about it (a refused one gives the connection back, useKey). */
  acceptOffer(): Promise<GateState> | undefined {
    const token = this.offered;
    if (token === undefined) return undefined;
    return this.tryKey(token, true);
  }

  /** Keeps this tab's own key: the offer goes, and nothing else changes. */
  declineOffer(): void { this.setOffer(undefined); }

  get offerRefused(): number | undefined { return this.offerRefusalKey === undefined ? undefined : this.refusalId; }

  dismissOfferRefusal(): void { this.setOfferRefusal(undefined); }

  /** Told when an offer or its refusal notice changes. */
  readonly subscribeOffer = (listener: () => void): (() => void) => {
    this.offerListeners.add(listener);
    return () => { this.offerListeners.delete(listener); };
  };

  private setOffer(token: string | undefined): void {
    this.offered = token;
    this.publishOffer();
  }

  private setOfferRefusal(keptKey: string | undefined): void {
    this.offerRefusalKey = keptKey;
    this.refusalId += 1;
    this.publishOffer();
  }

  private publishOffer(): void {
    for (const listener of [...this.offerListeners]) listener();
  }

  /** Synchronous API replacement only, not a gate/epoch publication or authority renewal.
   * Observe subscribe as well: project evidence, readiness and recovery epochs publish there.
   */
  subscribeIdentity(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => { this.identityListeners.delete(listener); };
  }

  /**
   * Use a new key (pasted, or a printed link opened in this tab), then ask the server whether it is accepted. A question
   * still on its way with the old key (the 2 s poll) is not waited for: its answer is about the old key and is dropped.
   * While another key holds a ready connection, that key and its client are kept aside: if the server refuses the new
   * key, they are given back and asked about again, so the page stays ready on them and shows no key card.
   */
  useKey(token: string): Promise<GateState> {
    return this.tryKey(token, false);
  }

  private tryKey(token: string, offered: boolean): Promise<GateState> {
    // Using a key answers any offer that waits.
    if (this.offered !== undefined) this.setOffer(undefined);
    const keeper = this.held ?? (this.current.kind === "ready" && this.key !== undefined ? { key: this.key, client: this.client } : undefined);
    this.held = keeper === undefined || keeper.key === token ? undefined : { ...keeper, offered };
    this.replace(token);
    return this.probe();
  }

  /** Forgets the key (this tab's stored copy too); the page reloads after it, so nothing the old key read stays on screen. */
  signOut(): void {
    this.key = undefined;
    this.onSignOut?.();
    setActiveAccount(accountOf(this.baseUrl, undefined), true);
    this.client = this.makeClient();
  }

  /**
   * Moves a tab that holds no key straight to the `no-token` gate on first paint without sending an unauthenticated
   * `GET /studio/v1/info` request that would trigger a 401. When `studio-serve-token` meta is empty and the page is
   * not embedded, reads the server kind (`serve` or `dev`) from the public `GET /health` answer so an `omega serve`
   * page without token-source metadata still shows the serve token card. When the tab already holds a key, probes the
   * server normally.
   */
  async requireKey(): Promise<GateState> {
    if (this.hasKey) return this.probe();
    const client = this.client;
    const embedded = isEmbedded();
    const serveMeta = !embedded && typeof document !== "undefined"
      ? document.querySelector<HTMLMetaElement>(`meta[name="${SERVE_TOKEN_META}"]`)?.content?.trim() ?? ""
      : "";
    if (embedded) return this.set({ kind: "no-token" });
    const facts = await loadKeyFacts();
    if (client !== this.client) return this.current;
    if (serveMeta.length > 0) return this.set({ kind: "no-token", via: "serve" });
    const server = await facts?.readServer(this.baseUrl) ?? "dev";
    if (client !== this.client) return this.current;
    return this.set({ kind: "no-token", server });
  }

  /** Asks the server (GET info) and sets the gate from its answer, unless a new key was given meanwhile. */
  probe(): Promise<GateState> {
    if (this.probing !== undefined) return this.probing;
    const client = this.client;
    const key = this.key;
    // Declared before it is set, so the answer can tell whether it is still the probe this connection waits on.
    let probing: Promise<GateState> | undefined = undefined;
    probing = (async () => {
      let gate: GateState;
      let refused = false;
      try { gate = gateForInfo(await client.info()); }
      catch (error) {
        gate = error instanceof TypeError && browserOffline()
          ? { kind: "offline" }
          : gateForFailure(error, this.key !== undefined, true) ?? { kind: "unreachable" };
        // A 401 for the key this question carried: the tab's slot lets go of it (a key stored since then stays).
        if (key !== undefined && error instanceof StudioClientError && error.status === 401) {
          refused = true;
          try { this.onRefused?.(key); } catch { /* the slot is off: nothing to remove */ }
        }
      }
      // A key card names its server (omega dev's key or omega serve's token); a framed card keeps its host's words, a sign-in
      // card asks for its access key, and a refused key that hands the connection back to a held one (answer) shows no card.
      // omega dev's card loads its facts (KeyFacts.tsx) with the 401 that calls for it; a refusal that names no server reads
      // the server's public health answer, and the card is that server's key card (omega serve's access token, else omega dev's key).
      // omega serve's card loads them too: its first card and its rejected card name where the server reads its token (KeyFacts.tsx
      // ServeTokenWhere), so the first card is whole when its gate is set and a wrong token pasted there is refused at once.
      const card = gate.kind === "no-token" || (gate.kind === "rejected" && this.held === undefined) ? gate : undefined;
      if (card !== undefined && card.served !== true && client === this.client && !isEmbedded()) {
        const facts = await loadKeyFacts();
        if (card.via === undefined) gate = { ...card, server: await facts?.readServer(this.baseUrl) ?? "dev" };
      }
      // A server that answers is reachable whatever the browser reports (omega dev on this machine, Wi-Fi off).
      if (client !== this.client) return this.current;
      // Any other answer (unreachable included) leaves what is known of the key as it was; an accepted key clears the refusal.
      if (refused) this.refused = key; else if (gate.kind === "ready") { this.refused = undefined; this.accepted = key; }
      return this.probing === probing ? this.answer(gate) : this.current;
    })();
    this.probing = probing;
    void probing.finally(() => { if (this.probing === probing) this.probing = undefined; });
    return probing;
  }

  /** Runs a request; when it fails in a way that concerns the connection, the gate is checked again. */
  async call<T>(request: (client: StudioClient) => Promise<T>): Promise<T> {
    try { return await request(this.client); }
    catch (error) {
      this.report(error);
      throw error;
    }
  }

  /**
   * GETs a `/studio/v1` path that answers with text, not JSON (a component bundle), with this connection's key; a refusal
   * is a StudioClientError, and one that concerns the connection is reported as `call` does.
   */
  async fetchText(path: string, signal?: AbortSignal): Promise<string> {
    return this.call(async () => {
      const response = await fetch(this.baseUrl + path, withStudioToken(this.key ?? "", { method: "GET", ...(signal === undefined ? {} : { signal }) }));
      if (!response.ok) throw new StudioClientError(response.status, "invalid_request", `Request failed (${String(response.status)})`);
      return response.text();
    });
  }

  /** A failure seen elsewhere (a stream): a 401 or an unanswered request sends the page back to the gate. */
  report(error: unknown): void {
    if (this.leaving || gateForFailure(error, this.key !== undefined) === undefined) return;
    setTimeout(() => { if (!this.leaving) void this.probe(); }, REPORT_DELAY_MS);
  }

  /** Probe on reconnect, dropping any pending answer from the offline period. */
  networkBack(): void {
    if (this.leaving) return;
    if (this.current.kind === "offline") this.probing = undefined;
    if (this.current.kind === "unreachable" || this.current.kind === "offline") void this.probe();
  }

  /**
   * The browser says the network is gone (its `offline` event): the page says so before in-flight reads can fail, and
   * asks the server at once. One still answering (on this machine, it usually is) puts the page back to ready.
   */
  networkGone(): void {
    if (this.leaving || this.current.kind !== "ready") return;
    if (browserOffline()) this.set({ kind: "offline" });
    void this.probe();
  }

  /** The page is being left (pagehide), or shown again (pageshow): while it is left, failures are not reported. */
  setLeaving(leaving: boolean): void { this.leaving = leaving; }

  /** The server's answer for the current client: a refused new key gives the connection back to the key it held. */
  private answer(gate: GateState): GateState | Promise<GateState> {
    const held = this.held;
    this.held = undefined;
    if (held === undefined || gate.kind !== "rejected") {
      if (gate.kind === "ready" && this.key !== this.offerRefusalKey) this.setOfferRefusal(undefined);
      return this.set(gate);
    }
    this.replace(held.key, held.client);
    if (held.offered) this.setOfferRefusal(held.key);
    return this.probe();
  }

  /** Gives the connection `token`, with `client` when it is the one that key held (else a new one). */
  private replace(token: string, client?: StudioClient): void {
    this.key = token;
    this.onKey?.(token);
    setActiveAccount(accountOf(this.baseUrl, undefined));
    this.client = client ?? this.makeClient();
    this.probing = undefined;
    // The API was replaced: tell its observers before the probe. Dispatch over a snapshot: a listener that
    // unsubscribes and re-subscribes must not be revisited, and an observer cannot prevent the probe.
    for (const listener of [...this.identityListeners]) {
      try { listener(); } catch { /* An observer cannot prevent the probe or change gate listener behavior. */ }
    }
  }

  private set(gate: GateState): GateState {
    const wasReady = this.current.kind === "ready";
    this.current = gate;
    if (gate.kind === "ready") { this.everReady = true; this.servedBy = gate.info.server?.name; }
    // What this browser keeps per account follows the caller info names; a refused key reads as no one's.
    if (gate.kind === "ready") setActiveAccount(accountOf(this.baseUrl, gate.info));
    else if (gate.kind === "no-token" || gate.kind === "rejected" || gate.kind === "forbidden") setActiveAccount(accountOf(this.baseUrl, undefined));
    if (gate.kind === "ready" && !wasReady) this.generation += 1;
    for (const listener of this.listeners) listener(gate, this.generation);
    return gate;
  }

  /** Authenticated same-origin request using this session's active bearer token. */
  requestJson(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.key !== undefined && this.key.length > 0) {
      headers.set("authorization", `Bearer ${this.key}`);
    }
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return fetch(`${this.baseUrl}${path}`, { ...init, headers });
  }

  private makeClient(): StudioClient {
    // The page's own client: the runs it starts are stamped as a person's Studio start, not an API client's (startedBy).
    return new StudioClient({ baseUrl: this.baseUrl, token: this.key ?? "", fetch: (input, init) => fetch(input, init), startedIn: "graph" });
  }
}
