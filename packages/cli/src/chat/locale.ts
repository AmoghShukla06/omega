/**
 * The chat locale preference and the first shared message catalog.
 *
 * `auto` deliberately remains a preference rather than a resolved value so a saved config follows
 * a user's operating-system language when they move between machines. Every caller resolves it at
 * the boundary where it has the right environment (the CLI's injected environment in tests and
 * startup, or `process.env` for the interactive TUI).
 */
export const CHAT_LOCALE_PREFERENCES = ["auto", "en", "es", "fr", "de", "pt-BR", "ja", "zh-CN"] as const;
export type ChatLocale = (typeof CHAT_LOCALE_PREFERENCES)[number];
export type ResolvedChatLocale = Exclude<ChatLocale, "auto">;

const LANGUAGE_ALIASES: Readonly<Record<string, ResolvedChatLocale>> = {
  en: "en",
  es: "es",
  fr: "fr",
  de: "de",
  pt: "pt-BR",
  "pt-br": "pt-BR",
  ja: "ja",
  zh: "zh-CN",
  "zh-cn": "zh-CN"
};

export function normalizeChatLocale(value: string): ChatLocale | undefined {
  const normalized = value.trim().replaceAll("_", "-").toLowerCase();
  if (normalized === "auto") return "auto";
  const exact = LANGUAGE_ALIASES[normalized];
  if (exact !== undefined) return exact;
  return LANGUAGE_ALIASES[normalized.split("-", 1)[0] ?? ""];
}

export function resolveChatLocale(preference: ChatLocale | string | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedChatLocale {
  const explicit = preference === undefined ? undefined : normalizeChatLocale(preference);
  if (explicit !== undefined && explicit !== "auto") return explicit;
  for (const name of ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] as const) {
    const value = env[name];
    if (value === undefined) continue;
    for (const candidate of value.split(":")) {
      const locale = normalizeChatLocale(candidate);
      if (locale !== undefined && locale !== "auto") return locale;
    }
  }
  return "en";
}

interface ChatLocaleMessages {
  readonly language: string;
  readonly languageSet: string;
  readonly languageAuto: string;
  readonly languageInvalid: string;
  readonly languageAvailable: string;
}

const LANGUAGE_MESSAGES: Readonly<Record<ResolvedChatLocale, ChatLocaleMessages>> = {
  en: {
    language: "Language",
    languageSet: "Language set to",
    languageAuto: "Language follows the operating system",
    languageInvalid: "Unknown language",
    languageAvailable: "Available languages"
  },
  es: {
    language: "Idioma",
    languageSet: "Idioma establecido en",
    languageAuto: "El idioma sigue al sistema operativo",
    languageInvalid: "Idioma desconocido",
    languageAvailable: "Idiomas disponibles"
  },
  fr: {
    language: "Langue",
    languageSet: "Langue définie sur",
    languageAuto: "La langue suit le système d'exploitation",
    languageInvalid: "Langue inconnue",
    languageAvailable: "Langues disponibles"
  },
  de: {
    language: "Sprache",
    languageSet: "Sprache festgelegt auf",
    languageAuto: "Die Sprache folgt dem Betriebssystem",
    languageInvalid: "Unbekannte Sprache",
    languageAvailable: "Verfügbare Sprachen"
  },
  "pt-BR": {
    language: "Idioma",
    languageSet: "Idioma definido como",
    languageAuto: "O idioma segue o sistema operacional",
    languageInvalid: "Idioma desconhecido",
    languageAvailable: "Idiomas disponíveis"
  },
  ja: {
    language: "言語",
    languageSet: "言語を設定しました",
    languageAuto: "言語はオペレーティングシステムに従います",
    languageInvalid: "不明な言語",
    languageAvailable: "利用可能な言語"
  },
  "zh-CN": {
    language: "语言",
    languageSet: "语言已设置为",
    languageAuto: "语言跟随操作系统",
    languageInvalid: "未知语言",
    languageAvailable: "可用语言"
  }
};

export function chatLocaleMessages(locale: ChatLocale | string | undefined, env?: NodeJS.ProcessEnv): ChatLocaleMessages {
  return LANGUAGE_MESSAGES[resolveChatLocale(locale, env)] ?? LANGUAGE_MESSAGES.en;
}

/** One shared catalog entry used by the TUI's compatibility guidance. */
const RETIRED_COMMAND_MESSAGES_ES: Readonly<Record<string, string>> = {
  "/yolo": "/mode full-access permite que Omega actúe sin preguntar; o inicia omega chat --yolo",
  "/fewer-permission-prompts": "/approve <command> evita el aviso para ese comando; /mode auto-edit lo evita para ediciones",
  "/tui": "el diseño de pantalla completa se activa al iniciar: omega chat --fullscreen",
  "/focus": "no existe una vista de enfoque; /verbose cambia cuánto detalle muestran las respuestas",
  "/scroll-speed": "la velocidad de desplazamiento es un ajuste de tu terminal, no de Omega",
  "/experimental": "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/enable": "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/disable": "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/voice": "no hay entrada de voz; usa el dictado de tu sistema",
  "/image": "adjunta una imagen con @<path> (por ejemplo @screenshot.png) o pégala desde el portapapeles con Ctrl+V",
  "/heapdump": "el chat no toma volcados de memoria; /doctor comprueba su estado",
  "/setup-bedrock": "no hay un backend de Amazon Bedrock; /models muestra los proveedores disponibles",
  "/setup-vertex": "apunta OMEGA_VERTEX_CREDS a una clave de cuenta de servicio y luego inicia omega chat --backend vertex",
  "/upgrade": "la facturación no está en el chat; /usage muestra los tokens y el coste de esta sesión",
  "/usage-credits": "la facturación no está en el chat; /usage muestra los tokens y el coste de esta sesión",
  "/passes": "Omega no tiene pases de cuenta; /help muestra lo que puedes hacer",
  "/stickers": "Omega no tiene extras de cuenta; /help muestra lo que puedes hacer",
  "/claude-api": "la documentación de la API del proveedor no se abre desde el chat; /models muestra tus modelos y proveedores",
  "/privacy-settings": "/privacy muestra qué guarda Omega en este equipo y dónde",
  "/profile": "/profiles muestra tus perfiles; /profiles use <name> cambia al indicado",
  "/reload-plugins": "no se recarga nada durante la sesión; /plugins muestra los plugins instalados",
  "/reload-skills": "no se recarga nada durante la sesión; /skills muestra las habilidades instaladas",
  "/chrome": "/browser muestra las herramientas de navegador que Omega puede controlar",
  "/plugin": "/plugins muestra los plugins instalados",
  "/color": "/theme cambia los colores",
  "/keybindings": "/keymap default|vim elige el mapa de teclas de entrada",
  "/powerup": "/quickstart muestra los consejos iniciales",
  "/team-onboarding": "/handoff prepara esta sesión para un compañero",
  "/unarchive": "/sessions muestra las sesiones guardadas; /resume <n> abre una",
  "/desktop": "no existe una aplicación de escritorio; /export guarda este chat como markdown",
  "/teleport": "no hay sesiones alojadas que importar; /resume abre una sesión guardada",
  "/remote-control": "no existe control remoto; /handoff prepara esta sesión para más tarde",
  "/mobile": "no existe una aplicación móvil; /copy-context copia el contexto para pegarlo en otro lugar",
  "/remote": "un espacio de trabajo remoto se conecta al iniciar: omega chat --workspace-server <url>"
};

export function localizedRetiredChatPointer(
  command: string,
  locale: ChatLocale | string | undefined,
  fallback: string
): string {
  if (resolveChatLocale(locale) === "es") return RETIRED_COMMAND_MESSAGES_ES[command.toLowerCase()] ?? fallback;
  return fallback;
}
