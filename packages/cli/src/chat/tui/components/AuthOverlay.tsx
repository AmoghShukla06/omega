import { Box, Text, useInput, type Key } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import { reusableLoginLabel } from "../../reusable-login.js";
import {
  AUTH_MENU_REUSABLE_LOGINS,
  OAUTH_PROVIDER_MENU_ENTRIES,
  authMenuOffers,
  oauthMethodToVendor,
  providerSignInMethods,
  type AuthMethod,
  type OAuthProviderCoverage,
  type OAuthProviderMenuEntry,
  type OAuthProviderMethod,
  type ProviderSignInMethod
} from "../auth-menu-offers.js";
import { CONNECT_OAUTH_PROVIDERS } from "../../../connect/providers.js";
import type { ConnectVendor } from "../../../connect/store.js";
import { truncateText } from "../../utils.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { asConsentKey } from "../terminal-input-guard.js";
import { boundedOverlayWidth } from "./overlay-width.js";

// The menu and import guidance share a non-UI rule; retain the existing public import path.
export {
  AUTH_MENU_REUSABLE_LOGINS,
  OAUTH_PROVIDER_MENU_ENTRIES,
  authMenuOffers,
  oauthMethodToVendor,
  providerSignInMethods,
  type AuthMethod,
  type AuthMenuEntry,
  type OAuthProviderCoverage,
  type OAuthProviderMenuEntry,
  type OAuthProviderMethod,
  type ProviderSignInMethod
} from "../auth-menu-offers.js";

interface AuthKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  /** Ink reports Ctrl-C as `c` + ctrl; a chord is never a choice and never typing. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type AuthOverlayAction =
  | { readonly kind: "choose"; readonly method: AuthMethod }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cancel" }
  /**
   * Printable text this menu does not own. It REPLACES the composer, so without handing it back the
   * sentence someone was typing is destroyed by the menu that interrupted them — and every character
   * used to fall through to `noop`.
   */
  | { readonly kind: "stray"; readonly text: string }
  /** Enter after typing: nothing is chosen, and the menu says why (it used to be a silent no-op). */
  | { readonly kind: "refuse" }
  | { readonly kind: "noop" };

/**
 * The order: API key first and highlighted (works for every supported provider, no browser or
 * terms prompt), then Subscription / OAuth sign-in (Anthropic Claude Pro/Max, Claude Code import, ChatGPT, GitHub
 * Copilot, xAI, Google Gemini / AI Ultra, Qwen Code, OpenRouter PKCE, Snowflake Cortex, DigitalOcean GenAI), Anthropic Console, and Future AGI AI Gateway.
 */
export interface AuthMethodEntry {
  readonly method: AuthMethod;
  readonly label: string;
  readonly hint: string;
  readonly coverage?: OAuthProviderCoverage;
}

export const AUTH_METHODS: readonly AuthMethodEntry[] = ([
  {
    method: "apikey",
    label: "Use an API key",
    hint: "paste a key from any supported model provider"
  },
  {
    method: "oauth",
    label: "Sign in with a subscription / OAuth",
    hint: "Claude Pro/Max, ChatGPT, Google, Vertex AI, GitHub Copilot, Azure CLI and more providers"
  },
  {
    method: "browser-anthropic",
    label: "Sign in to the Anthropic Console",
    hint: "opens the Anthropic Console in your browser to create an API key (metered), then paste it here"
  },
  {
    method: "gateway",
    label: "Future AGI AI Gateway",
    hint: "one Future AGI Gateway login for 39 frontier models (`omega login --device` or `--api-key <key> --gateway-url <url>`)"
  },
  {
    method: "reuse",
    label: "Reuse existing login",
    hint: `use a ${AUTH_MENU_REUSABLE_LOGINS.map(reusableLoginLabel).join(" / ")} login already saved on this machine — instant if one exists`
  }
] satisfies readonly AuthMethodEntry[]).filter((entry) => authMenuOffers({ method: entry.method }));

export const OAUTH_PROVIDER_METHODS: readonly AuthMethodEntry[] = OAUTH_PROVIDER_MENU_ENTRIES.map((entry) => ({
  method: entry.method,
  label: entry.label,
  hint: entry.hint,
  coverage: entry.coverage
}));

/**
 * Order the auth methods when a reusable login was detected on this machine.
 * Detection can reorder only an already-offered reuse row; it cannot create one.
 */
export function orderAuthMethods(detectedOffer?: string): readonly AuthMethodEntry[] {
  if (detectedOffer === undefined || detectedOffer.length === 0) {
    return AUTH_METHODS;
  }
  const reuse = AUTH_METHODS.find((m) => m.method === "reuse");
  const apikey = AUTH_METHODS.find((m) => m.method === "apikey");
  if (reuse === undefined || apikey === undefined) {
    return AUTH_METHODS;
  }
  return [
    apikey,
    { ...reuse, label: detectedOffer, hint: "found on this machine — no browser, no key, ready in seconds" },
    ...AUTH_METHODS.filter((m) => m.method !== "reuse" && m.method !== "apikey")
  ];
}

/** Pure key dispatch — exported so the keystroke matrix is testable without mounting Ink. */
export function authOverlayAction(
  ch: string,
  key: AuthKey,
  sel: number,
  count: number,
  methods: readonly AuthMethodEntry[] = AUTH_METHODS,
  /**
   * Has the user typed printable text into this overlay already? `ApiKeyOverlay` (S26) settled this
   * rule for the same reason: "BEFORE any key is typed, a digit 1-9 quick-picks that vendor; once the
   * key has content, digits append … so quick-pick never eats a real keystroke."
   */
  typed = false
): AuthOverlayAction {
  if (key.escape || (key.ctrl === true && ch === "c")) { return { kind: "cancel" }; }
  if (key.ctrl === true || key.meta === true) { return { kind: "noop" }; }
  const digit = Number.parseInt(ch, 10);
  if (!typed && Number.isInteger(digit) && digit >= 1 && digit <= count) {
    const m = methods[digit - 1];
    if (m !== undefined) { return { kind: "choose", method: m.method }; }
  }
  if (key.return) {
    // Typing disarms Enter, exactly as it does on the onboarding chooser: the keystroke that ends a
    // sentence must not also answer a question the user was not looking at.
    if (typed) { return { kind: "refuse" }; }
    const m = methods[sel];
    return m !== undefined ? { kind: "choose", method: m.method } : { kind: "noop" };
  }
  if (key.upArrow && sel > 0) { return { kind: "move", delta: -1 }; }
  if (key.downArrow && sel < count - 1) { return { kind: "move", delta: 1 }; }
  // Paste markers (Ink hands them over as `[200~`) and escape bytes are not the user talking.
  const text = sanitizeStrayPromptText(ch);
  if (text !== undefined) { return { kind: "stray", text }; }
  return { kind: "noop" };
}

export interface AuthOverlayProps extends WithTheme {
  readonly onChoose: (method: AuthMethod) => void;
  readonly onCancel?: () => void;
  /**
   * The one-line offer for a login already saved on this machine (`reusableLoginOffer(...)`).
   */
  readonly reusableOffer?: string;
  /** Text typed here that the menu does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Optional initial step (`"main"` default, or `"oauth-providers"` for tests / direct entry). */
  readonly initialStep?: "main" | "oauth-providers";
  /** Terminal width used to keep the bordered menu readable in narrow windows. */
  readonly columns?: number;
}

/** A bordered "Log in / add a provider" menu — pick a method or choose an OAuth provider. */
export function AuthOverlay({
  theme,
  onChoose,
  onCancel,
  reusableOffer,
  onStrayInput,
  initialStep = "main",
  columns
}: AuthOverlayProps) {
  const [step, setStep] = useState<"main" | "oauth-providers">(initialStep);
  const [sel, setSel] = useState(0);
  const [typed, setTypedState] = useState(false);
  const [refused, setRefused] = useState(false);
  // Read through refs: burst input can arrive before Ink commits the menu state change.
  const stepRef = useRef<"main" | "oauth-providers">(initialStep);
  const selRef = useRef(0);
  const typedRef = useRef(false);
  const pastingRef = useRef(false);
  const handleKey = useRef<(ch: string, key: Key) => void>(() => undefined);
  const setTyped = (value: boolean): void => { typedRef.current = value; setTypedState(value); };
  const methods = step === "oauth-providers" ? OAUTH_PROVIDER_METHODS : orderAuthMethods(reusableOffer);
  useInput((ch, key) => { handleKey.current(ch, key); });
  handleKey.current = (ch, key) => {
    const marker = carriesPasteMarker(ch);
    const pastePayload = pastingRef.current || marker;
    if (marker && /\[200~/.test(ch)) { pastingRef.current = true; }
    if (marker && /\[201~/.test(ch)) { pastingRef.current = false; }
    const activeStep = stepRef.current;
    const activeMethods = activeStep === "oauth-providers" ? OAUTH_PROVIDER_METHODS : orderAuthMethods(reusableOffer);
    const pastedText = sanitizeStrayPromptText(ch);
    const action = pastePayload
      ? pastedText !== undefined
        ? { kind: "stray" as const, text: pastedText }
        : { kind: "noop" as const }
      : authOverlayAction(ch, key, selRef.current, activeMethods.length, activeMethods, typedRef.current);
    if (action.kind === "choose") {
      if (action.method === "oauth") {
        stepRef.current = "oauth-providers";
        selRef.current = 0;
        setStep("oauth-providers");
        setSel(0);
        setTyped(false);
        setRefused(false);
        return;
      }
      onChoose(action.method);
    } else if (action.kind === "move") {
      // Navigating is an unambiguous act of choosing, so it re-arms the digit and Enter keys.
      setTyped(false);
      setRefused(false);
      const next = Math.min(Math.max(0, selRef.current + action.delta), activeMethods.length - 1);
      selRef.current = next;
      setSel(next);
    } else if (action.kind === "cancel") {
      if (activeStep === "oauth-providers") {
        stepRef.current = "main";
        selRef.current = 0;
        setStep("main");
        setSel(0);
        setTyped(false);
        setRefused(false);
      } else {
        onCancel?.();
      }
    } else if (action.kind === "stray") {
      setTyped(true);
      onStrayInput?.(action.text);
    } else if (action.kind === "refuse") {
      setRefused(true);
    }
  };
  const selected = methods[sel] ?? methods[0]!;
  const selectedVendor = step === "oauth-providers" ? oauthMethodToVendor(selected.method) : undefined;
  const availableMethodsLine =
    step === "oauth-providers" && selected.method === "claude-code"
      ? `available for anthropic: ${providerSignInMethods("anthropic").map((m) => m.label).join(" · ")}`
      : selectedVendor !== undefined
        ? `available for ${selectedVendor}: ${providerSignInMethods(selectedVendor).map((m) => m.label).join(" · ")}`
        : undefined;
  const coverageLines = selected.coverage === undefined
    ? []
    : [
        `connects: ${selected.coverage.connection}`,
        `works: ${selected.coverage.works}`,
        `limits: ${selected.coverage.limits}`
      ];
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string, reserve = 0): string => contentWidth === undefined
    ? text
    : truncateText(text, Math.max(1, contentWidth - reserve));
  const footer = typed
    ? `↑/↓ select · enter choose · esc ${step === "oauth-providers" ? "back" : "cancel"}`
    : `↑/↓ select · 1-${methods.length} quick-pick · enter choose · esc ${step === "oauth-providers" ? "back" : "cancel"}`;

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1} {...(width !== undefined ? { width } : {})}>
      <Text bold color={theme.accent} wrap="truncate-end">
        {clip(step === "oauth-providers" ? "sign in with a subscription / OAuth" : "log in / add a provider")}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {methods.map((m, i) => {
          const active = sel === i;
          return (
            <Text key={m.method}>
              <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
              <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active} wrap="truncate-end">{` ${i + 1}. ${clip(m.label, 6)} `}</Text>
            </Text>
          );
        })}
      </Box>
      {/* One contextual line for the highlighted method — keeps rows short (no per-row wrapping). */}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted} wrap="truncate-end">{clip(selected.hint)}</Text>
        {availableMethodsLine !== undefined ? (
          <Text color={theme.dim} wrap="truncate-end">{clip(availableMethodsLine)}</Text>
        ) : null}
        {coverageLines.map((line) => (
          <Text key={line} color={theme.dim} wrap="truncate-end">{clip(line)}</Text>
        ))}
      </Box>
      {/* Where it lands + the OTHER login. This overlay authenticates a MODEL VENDOR. Org/account
          sign-in (email one-time code or --password) is `omega account login` and writes account.json. */}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.dim} wrap="truncate-end">{clip("stored ~/.omega/connect.json (0600, or $OMEGA_HOME) · /logout drops it")}</Text>
        <Text color={theme.dim} wrap="truncate-end">{clip("org/account is separate: omega account login (email code or --password)")}</Text>
      </Box>
      {typed ? (
        <Box marginTop={1}>
          <Text color={refused ? theme.warn : theme.muted} wrap="truncate-end">{clip(refused
            ? "you were typing, so Enter did not choose — press ↑/↓ to pick a way to log in"
            : "your typing is kept for your message · press ↑/↓ to pick a way to log in")}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">{clip(footer)}</Text>
      </Box>
    </Box>
  );
}

interface TermsKey {
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

/**
 * Pure key dispatch for {@link SubscriptionTermsCard}: `y` acknowledges; `n`, Esc and Ctrl-C go back;
 * every other key, Enter included, does nothing — an acknowledgment is never the stray Enter that chose
 * the menu row.
 */
export function subscriptionTermsAction(ch: string, key: TermsKey, armed = true): "accept" | "decline" | "noop" {
  if (key.escape === true || (key.ctrl === true && ch === "c")) { return "decline"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  if (ch === "n" || ch === "N") { return "decline"; }
  if (!armed) { return "noop"; }
  if (ch === "y" || ch === "Y") { return "accept"; }
  return "noop";
}

/** Props of {@link SubscriptionTermsCard}. */
export interface SubscriptionTermsCardProps extends WithTheme {
  /** The vendor-specific terms notice, one unwrapped paragraph; the card wraps it. */
  readonly notice: string;
  /** Optional vendor id so the card heading names the exact provider whose terms are shown. */
  readonly vendor?: string;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

/**
 * Subscription/OAuth terms card asked inside the TUI before opening the browser or device flow.
 * Shows ONLY the selected vendor's own terms notice. One answer per card.
 */
export function SubscriptionTermsCard({ theme, notice, vendor, onAccept, onDecline }: SubscriptionTermsCardProps) {
  const answered = useRef(false);
  const shownAtRef = useRef(Date.now());
  useInput((ch, inkKey) => {
    if (answered.current) { return; }
    const key = asConsentKey(inkKey);
    const armed = consentShortcutsArmed({
      shownMs: Date.now() - shownAtRef.current,
      strayText: false,
      arrivalBarrier: false
    });
    const action = subscriptionTermsAction(ch, key, armed);
    if (action === "accept") { answered.current = true; onAccept(); }
    else if (action === "decline") { answered.current = true; onDecline(); }
  });
  const vendorLabel =
    vendor !== undefined ? (CONNECT_OAUTH_PROVIDERS[vendor as ConnectVendor]?.label ?? vendor) : undefined;
  const heading = vendorLabel !== undefined ? `subscription login terms · ${vendorLabel}` : "subscription login terms";
  return (
    <Box borderStyle="round" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.warn}>{heading}</Text>
      <Box marginTop={1}>
        <Text color={theme.text}>{`⚠ ${notice}`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{"your acknowledgment is saved in ~/.omega/connect.json (or $OMEGA_HOME); later logins for this vendor do not ask again"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"y acknowledge and continue · n or esc go back"}</Text>
      </Box>
    </Box>
  );
}
