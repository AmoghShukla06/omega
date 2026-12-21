/**
 * The chat locale preference and the first shared message catalog.
 *
 * `auto` deliberately remains a preference rather than a resolved value so a saved config follows
 * a user's operating-system language when they move between machines. Every caller resolves it at
 * the boundary where it has the right environment (the CLI's injected environment in tests and
 * startup, or `process.env` for the interactive TUI).
 */
export const CHAT_LOCALE_PREFERENCES = [
  "auto",
  "en",
  "es",
  "fr",
  "de",
  "pt-BR",
  "ja",
  "zh-CN",
] as const;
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
  "zh-cn": "zh-CN",
};

export function normalizeChatLocale(value: string): ChatLocale | undefined {
  const normalized = value.trim().replaceAll("_", "-").toLowerCase();
  if (normalized === "auto") return "auto";
  const exact = LANGUAGE_ALIASES[normalized];
  if (exact !== undefined) return exact;
  return LANGUAGE_ALIASES[normalized.split("-", 1)[0] ?? ""];
}

export function resolveChatLocale(
  preference: ChatLocale | string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedChatLocale {
  const explicit = preference === undefined ? undefined : normalizeChatLocale(preference);
  if (explicit !== undefined && explicit !== "auto") return explicit;
  // `auto` follows the same environment order as the TUI copy and reply language (resolveOmegaLocale).
  const fromEnvironment = normalizeChatLocale(resolveOmegaLocale(env));
  return fromEnvironment === undefined || fromEnvironment === "auto" ? "en" : fromEnvironment;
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
    languageAvailable: "Available languages",
  },
  es: {
    language: "Idioma",
    languageSet: "Idioma establecido en",
    languageAuto: "El idioma sigue al sistema operativo",
    languageInvalid: "Idioma desconocido",
    languageAvailable: "Idiomas disponibles",
  },
  fr: {
    language: "Langue",
    languageSet: "Langue définie sur",
    languageAuto: "La langue suit le système d'exploitation",
    languageInvalid: "Langue inconnue",
    languageAvailable: "Langues disponibles",
  },
  de: {
    language: "Sprache",
    languageSet: "Sprache festgelegt auf",
    languageAuto: "Die Sprache folgt dem Betriebssystem",
    languageInvalid: "Unbekannte Sprache",
    languageAvailable: "Verfügbare Sprachen",
  },
  "pt-BR": {
    language: "Idioma",
    languageSet: "Idioma definido como",
    languageAuto: "O idioma segue o sistema operacional",
    languageInvalid: "Idioma desconhecido",
    languageAvailable: "Idiomas disponíveis",
  },
  ja: {
    language: "言語",
    languageSet: "言語を設定しました",
    languageAuto: "言語はオペレーティングシステムに従います",
    languageInvalid: "不明な言語",
    languageAvailable: "利用可能な言語",
  },
  "zh-CN": {
    language: "语言",
    languageSet: "语言已设置为",
    languageAuto: "语言跟随操作系统",
    languageInvalid: "未知语言",
    languageAvailable: "可用语言",
  },
};

export function chatLocaleMessages(
  locale: ChatLocale | string | undefined,
  env?: NodeJS.ProcessEnv,
): ChatLocaleMessages {
  return LANGUAGE_MESSAGES[resolveChatLocale(locale, env)] ?? LANGUAGE_MESSAGES.en;
}

/** One shared catalog entry used by the TUI's compatibility guidance. */
const RETIRED_COMMAND_MESSAGES_ES: Readonly<Record<string, string>> = {
  "/yolo": "/mode full-access permite que Omega actúe sin preguntar; o inicia omega chat --yolo",
  "/fewer-permission-prompts":
    "/approve <command> evita el aviso para ese comando; /mode auto-edit lo evita para ediciones",
  "/tui": "el diseño de pantalla completa se activa al iniciar: omega chat --fullscreen",
  "/focus":
    "no existe una vista de enfoque; /verbose cambia cuánto detalle muestran las respuestas",
  "/scroll-speed": "la velocidad de desplazamiento es un ajuste de tu terminal, no de Omega",
  "/experimental":
    "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/enable": "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/disable":
    "no hay indicadores de funciones para cambiar en el chat; /config muestra los ajustes",
  "/voice": "no hay entrada de voz; usa el dictado de tu sistema",
  "/image":
    "adjunta una imagen con @<path> (por ejemplo @screenshot.png) o pégala desde el portapapeles con Ctrl+V",
  "/heapdump": "el chat no toma volcados de memoria; /doctor comprueba su estado",
  "/setup-bedrock":
    "no hay un backend de Amazon Bedrock; /models muestra los proveedores disponibles",
  "/setup-vertex":
    "apunta OMEGA_VERTEX_CREDS a una clave de cuenta de servicio y luego inicia omega chat --backend vertex",
  "/upgrade":
    "la facturación no está en el chat; /usage muestra los tokens y el coste de esta sesión",
  "/usage-credits":
    "la facturación no está en el chat; /usage muestra los tokens y el coste de esta sesión",
  "/passes": "Omega no tiene pases de cuenta; /help muestra lo que puedes hacer",
  "/stickers": "Omega no tiene extras de cuenta; /help muestra lo que puedes hacer",
  "/claude-api":
    "la documentación de la API del proveedor no se abre desde el chat; /models muestra tus modelos y proveedores",
  "/privacy-settings": "/privacy muestra qué guarda Omega en este equipo y dónde",
  "/profile": "/profiles muestra tus perfiles; /profiles use <name> cambia al indicado",
  "/reload-plugins":
    "no se recarga nada durante la sesión; /plugins muestra los plugins instalados",
  "/reload-skills":
    "no se recarga nada durante la sesión; /skills muestra las habilidades instaladas",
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
  "/mobile":
    "no existe una aplicación móvil; /copy-context copia el contexto para pegarlo en otro lugar",
  "/remote":
    "un espacio de trabajo remoto se conecta al iniciar: omega chat --workspace-server <url>",
};

export function localizedRetiredChatPointer(
  command: string,
  locale: ChatLocale | string | undefined,
  fallback: string,
): string {
  if (resolveChatLocale(locale) === "es")
    return RETIRED_COMMAND_MESSAGES_ES[command.toLowerCase()] ?? fallback;
  return fallback;
}

/** Localized slash copy and the reply-language hint, resolved from `OMEGA_LOCALE` and the process locale. */
export const OMEGA_LOCALES = [
  "en",
  "es",
  "pt-BR",
  "fr",
  "de",
  "ja",
  "ko",
  "zh-CN",
  "hi",
  "ar",
] as const;

export type OmegaLocale = (typeof OMEGA_LOCALES)[number];
export type SlashFailureRecovery = "model" | "sandbox" | "auth" | "network" | "usage";

interface LocaleCopy {
  readonly languageName: string;
  readonly replyInstruction: string;
  readonly commandSummaries: Readonly<Record<string, string>>;
  readonly commandError: string;
  readonly recovery: Readonly<Record<SlashFailureRecovery, string>>;
}

const ENGLISH_COMMAND_SUMMARIES: Readonly<Record<string, string>> = {
  "/help": "see what you can do here",
  "/new": "start a fresh chat",
  "/resume": "pick up a past conversation",
  "/model": "choose which AI model to use",
  "/login": "connect an AI provider (sign in or paste a key)",
  "/add": "share a file or folder with the chat",
  "/diff": "see what files were changed",
  "/undo": "undo the file changes from the last reply",
  "/agents": "see agents working for you in the background",
  "/connect": "connect apps and tools",
  "/memory": "project memory — facts, conventions, session notes",
  "/settings": "show effective settings — change with /theme /keys /motion",
  "/stop": "stop the current response",
  "/exit": "leave the chat",
};

const COPY: Readonly<Record<OmegaLocale, LocaleCopy>> = {
  en: {
    languageName: "English",
    replyInstruction:
      "Use English for replies by default; follow an explicit language request from the user.",
    commandSummaries: ENGLISH_COMMAND_SUMMARIES,
    commandError: "hit an error.",
    recovery: {
      model: "Fix: type /model to pick one, or run `omega models` to see the catalog.",
      sandbox: "Fix: type /sandbox to see what's allowed, or /mode to change permission posture.",
      auth: "Fix: type /login to sign in again or choose an API key.",
      network: "Fix: check your internet connection and retry.",
      usage: "Try /help {token} for usage.",
    },
  },
  es: {
    languageName: "Spanish",
    replyInstruction:
      "Responde en español de forma predeterminada; sigue una petición explícita del usuario sobre el idioma.",
    commandSummaries: {
      "/help": "ver qué puedes hacer aquí",
      "/new": "empezar un chat nuevo",
      "/resume": "retomar una conversación anterior",
      "/model": "elegir qué modelo de IA usar",
      "/login": "conectar un proveedor de IA (iniciar sesión o pegar una clave)",
      "/add": "compartir un archivo o carpeta con el chat",
      "/diff": "ver qué archivos cambiaron",
      "/undo": "deshacer los cambios de archivos de la última respuesta",
      "/agents": "ver los agentes que trabajan en segundo plano",
      "/connect": "conectar aplicaciones y herramientas",
      "/memory": "memoria del proyecto — datos, convenciones y notas de sesión",
      "/settings": "ver la configuración efectiva — cambia con /theme /keys /motion",
      "/stop": "detener la respuesta actual",
      "/exit": "salir del chat",
    },
    commandError: "encontró un error.",
    recovery: {
      model:
        "Solución: escribe /model para elegir uno o ejecuta `omega models` para ver el catálogo.",
      sandbox:
        "Solución: escribe /sandbox para ver qué está permitido o /mode para cambiar los permisos.",
      auth: "Solución: escribe /login para iniciar sesión de nuevo o elegir una clave de API.",
      network: "Solución: comprueba tu conexión a Internet y vuelve a intentarlo.",
      usage: "Prueba /help {token} para ver el uso.",
    },
  },
  "pt-BR": {
    languageName: "Portuguese (Brazil)",
    replyInstruction:
      "Responda em português por padrão; siga um pedido explícito do usuário sobre o idioma.",
    commandSummaries: {
      "/help": "ver o que você pode fazer aqui",
      "/new": "iniciar um chat novo",
      "/resume": "retomar uma conversa anterior",
      "/model": "escolher qual modelo de IA usar",
      "/login": "conectar um provedor de IA (entrar ou colar uma chave)",
      "/add": "compartilhar um arquivo ou pasta com o chat",
      "/diff": "ver quais arquivos foram alterados",
      "/undo": "desfazer as alterações de arquivos da última resposta",
      "/agents": "ver os agentes trabalhando em segundo plano",
      "/connect": "conectar aplicativos e ferramentas",
      "/memory": "memória do projeto — fatos, convenções e notas da sessão",
      "/settings": "mostrar as configurações efetivas — altere com /theme /keys /motion",
      "/stop": "parar a resposta atual",
      "/exit": "sair do chat",
    },
    commandError: "encontrou um erro.",
    recovery: {
      model:
        "Correção: digite /model para escolher um ou execute `omega models` para ver o catálogo.",
      sandbox:
        "Correção: digite /sandbox para ver o que é permitido ou /mode para mudar as permissões.",
      auth: "Correção: digite /login para entrar novamente ou escolher uma chave de API.",
      network: "Correção: verifique sua conexão com a internet e tente novamente.",
      usage: "Tente /help {token} para ver o uso.",
    },
  },
  fr: {
    languageName: "French",
    replyInstruction:
      "Répondez en français par défaut ; suivez toute demande explicite de l’utilisateur concernant la langue.",
    commandSummaries: {
      "/help": "voir ce que vous pouvez faire ici",
      "/new": "démarrer une nouvelle discussion",
      "/resume": "reprendre une conversation passée",
      "/model": "choisir le modèle d’IA à utiliser",
      "/login": "connecter un fournisseur d’IA (se connecter ou coller une clé)",
      "/add": "partager un fichier ou un dossier avec le chat",
      "/diff": "voir quels fichiers ont changé",
      "/undo": "annuler les changements de fichiers de la dernière réponse",
      "/agents": "voir les agents qui travaillent en arrière-plan",
      "/connect": "connecter des applications et des outils",
      "/memory": "mémoire du projet — faits, conventions et notes de session",
      "/settings": "afficher les réglages effectifs — changer avec /theme /keys /motion",
      "/stop": "arrêter la réponse en cours",
      "/exit": "quitter le chat",
    },
    commandError: "a rencontré une erreur.",
    recovery: {
      model:
        "Correctif : tapez /model pour en choisir un, ou lancez `omega models` pour voir le catalogue.",
      sandbox:
        "Correctif : tapez /sandbox pour voir ce qui est autorisé, ou /mode pour modifier les permissions.",
      auth: "Correctif : tapez /login pour vous reconnecter ou choisir une clé API.",
      network: "Correctif : vérifiez votre connexion Internet et réessayez.",
      usage: "Essayez /help {token} pour voir l’utilisation.",
    },
  },
  de: {
    languageName: "German",
    replyInstruction:
      "Antworte standardmäßig auf Deutsch; folge einer ausdrücklichen Sprachbitte des Benutzers.",
    commandSummaries: {
      "/help": "sehen, was du hier tun kannst",
      "/new": "einen neuen Chat starten",
      "/resume": "eine frühere Unterhaltung fortsetzen",
      "/model": "das verwendete KI-Modell auswählen",
      "/login": "einen KI-Anbieter verbinden (anmelden oder Schlüssel einfügen)",
      "/add": "eine Datei oder einen Ordner mit dem Chat teilen",
      "/diff": "sehen, welche Dateien geändert wurden",
      "/undo": "Dateiänderungen der letzten Antwort rückgängig machen",
      "/agents": "Agenten im Hintergrund anzeigen",
      "/connect": "Apps und Werkzeuge verbinden",
      "/memory": "Projektspeicher — Fakten, Konventionen und Sitzungsnotizen",
      "/settings": "effektive Einstellungen anzeigen — mit /theme /keys /motion ändern",
      "/stop": "die aktuelle Antwort stoppen",
      "/exit": "den Chat verlassen",
    },
    commandError: "hat einen Fehler festgestellt.",
    recovery: {
      model:
        "Lösung: /model eingeben, um eines auszuwählen, oder `omega models` für den Katalog ausführen.",
      sandbox:
        "Lösung: /sandbox eingeben, um Erlaubtes zu sehen, oder /mode für die Berechtigungen.",
      auth: "Lösung: /login eingeben, um dich erneut anzumelden oder einen API-Schlüssel zu wählen.",
      network: "Lösung: Internetverbindung prüfen und erneut versuchen.",
      usage: "Mit /help {token} die Verwendung anzeigen.",
    },
  },
  ja: {
    languageName: "Japanese",
    replyInstruction:
      "通常は日本語で返信してください。ユーザーが明示的に指定した言語があれば従ってください。",
    commandSummaries: {
      "/help": "ここでできることを見る",
      "/new": "新しいチャットを始める",
      "/resume": "以前の会話を再開する",
      "/model": "使うAIモデルを選ぶ",
      "/login": "AIプロバイダーを接続する（サインインまたはキーを貼り付け）",
      "/add": "ファイルやフォルダーをチャットに共有する",
      "/diff": "変更されたファイルを見る",
      "/undo": "最後の返答によるファイル変更を取り消す",
      "/agents": "バックグラウンドで動くエージェントを見る",
      "/connect": "アプリとツールを接続する",
      "/memory": "プロジェクトメモリ — 事実、規約、セッションメモ",
      "/settings": "有効な設定を見る — /theme /keys /motion で変更",
      "/stop": "現在の応答を停止する",
      "/exit": "チャットを終了する",
    },
    commandError: "でエラーが発生しました。",
    recovery: {
      model: "対処法: /model で選択するか、`omega models` で一覧を表示します。",
      sandbox: "対処法: /sandbox で許可内容を確認するか、/mode で権限を変更します。",
      auth: "対処法: /login で再度サインインするか、APIキーを選択します。",
      network: "対処法: インターネット接続を確認して再試行してください。",
      usage: "/help {token} で使い方を確認してください。",
    },
  },
  ko: {
    languageName: "Korean",
    replyInstruction:
      "기본적으로 한국어로 답변하세요. 사용자가 명시한 언어 요청이 있으면 따르세요.",
    commandSummaries: {
      "/help": "여기서 할 수 있는 일 보기",
      "/new": "새 채팅 시작하기",
      "/resume": "이전 대화 이어가기",
      "/model": "사용할 AI 모델 선택하기",
      "/login": "AI 제공업체 연결하기 (로그인 또는 키 붙여넣기)",
      "/add": "파일이나 폴더를 채팅에 공유하기",
      "/diff": "변경된 파일 보기",
      "/undo": "마지막 답변의 파일 변경 취소하기",
      "/agents": "백그라운드에서 작업 중인 에이전트 보기",
      "/connect": "앱과 도구 연결하기",
      "/memory": "프로젝트 메모리 — 사실, 규칙, 세션 메모",
      "/settings": "유효한 설정 보기 — /theme /keys /motion으로 변경",
      "/stop": "현재 응답 중지하기",
      "/exit": "채팅 나가기",
    },
    commandError: "오류가 발생했습니다.",
    recovery: {
      model: "해결: /model에서 선택하거나 `omega models`로 목록을 확인하세요.",
      sandbox: "해결: /sandbox에서 허용된 작업을 확인하거나 /mode에서 권한을 변경하세요.",
      auth: "해결: /login에서 다시 로그인하거나 API 키를 선택하세요.",
      network: "해결: 인터넷 연결을 확인하고 다시 시도하세요.",
      usage: "/help {token}에서 사용법을 확인하세요.",
    },
  },
  "zh-CN": {
    languageName: "Simplified Chinese",
    replyInstruction: "默认使用简体中文回复；如果用户明确要求其他语言，请遵循用户的要求。",
    commandSummaries: {
      "/help": "查看你可以在这里做什么",
      "/new": "开始新的聊天",
      "/resume": "继续之前的对话",
      "/model": "选择要使用的 AI 模型",
      "/login": "连接 AI 提供商（登录或粘贴密钥）",
      "/add": "与聊天分享文件或文件夹",
      "/diff": "查看哪些文件发生了变化",
      "/undo": "撤销上一条回复造成的文件更改",
      "/agents": "查看正在后台为你工作的代理",
      "/connect": "连接应用和工具",
      "/memory": "项目记忆 — 事实、约定和会话笔记",
      "/settings": "查看有效设置 — 使用 /theme /keys /motion 修改",
      "/stop": "停止当前回复",
      "/exit": "离开聊天",
    },
    commandError: "出错了。",
    recovery: {
      model: "解决方法：输入 /model 选择模型，或运行 `omega models` 查看目录。",
      sandbox: "解决方法：输入 /sandbox 查看允许的操作，或使用 /mode 更改权限设置。",
      auth: "解决方法：输入 /login 重新登录或选择 API 密钥。",
      network: "解决方法：检查网络连接后重试。",
      usage: "输入 /help {token} 查看用法。",
    },
  },
  hi: {
    languageName: "Hindi",
    replyInstruction:
      "डिफ़ॉल्ट रूप से हिंदी में उत्तर दें; उपयोगकर्ता द्वारा स्पष्ट रूप से मांगी गई भाषा का पालन करें।",
    commandSummaries: {
      "/help": "देखें कि आप यहां क्या कर सकते हैं",
      "/new": "नई चैट शुरू करें",
      "/resume": "पिछली बातचीत फिर शुरू करें",
      "/model": "उपयोग करने वाला AI मॉडल चुनें",
      "/login": "AI प्रदाता कनेक्ट करें (साइन इन करें या कुंजी चिपकाएं)",
      "/add": "चैट के साथ फ़ाइल या फ़ोल्डर साझा करें",
      "/diff": "देखें कि कौन-सी फ़ाइलें बदली हैं",
      "/undo": "पिछली प्रतिक्रिया के फ़ाइल बदलाव वापस लें",
      "/agents": "पृष्ठभूमि में आपके लिए काम कर रहे एजेंट देखें",
      "/connect": "ऐप और टूल कनेक्ट करें",
      "/memory": "प्रोजेक्ट मेमोरी — तथ्य, परंपराएं और सत्र नोट्स",
      "/settings": "प्रभावी सेटिंग देखें — /theme /keys /motion से बदलें",
      "/stop": "वर्तमान उत्तर रोकें",
      "/exit": "चैट से बाहर निकलें",
    },
    commandError: "में एक त्रुटि हुई।",
    recovery: {
      model: "समाधान: /model लिखकर एक चुनें, या सूची देखने के लिए `omega models` चलाएं।",
      sandbox: "समाधान: अनुमति देखने के लिए /sandbox लिखें, या अनुमतियां बदलने के लिए /mode लिखें।",
      auth: "समाधान: फिर से साइन इन करने या API कुंजी चुनने के लिए /login लिखें।",
      network: "समाधान: इंटरनेट कनेक्शन जांचें और फिर कोशिश करें।",
      usage: "उपयोग देखने के लिए /help {token} आजमाएं।",
    },
  },
  ar: {
    languageName: "Arabic",
    replyInstruction: "استخدم العربية في الردود افتراضيًا؛ واتبع طلب المستخدم الصريح بشأن اللغة.",
    commandSummaries: {
      "/help": "اعرف ما يمكنك فعله هنا",
      "/new": "ابدأ محادثة جديدة",
      "/resume": "استأنف محادثة سابقة",
      "/model": "اختر نموذج الذكاء الاصطناعي الذي ستستخدمه",
      "/login": "اربط مزود ذكاء اصطناعي (سجّل الدخول أو الصق مفتاحًا)",
      "/add": "شارك ملفًا أو مجلدًا مع المحادثة",
      "/diff": "اعرض الملفات التي تغيرت",
      "/undo": "تراجع عن تغييرات الملفات من الرد الأخير",
      "/agents": "اعرض الوكلاء الذين يعملون لك في الخلفية",
      "/connect": "اربط التطبيقات والأدوات",
      "/memory": "ذاكرة المشروع — الحقائق والاتفاقيات وملاحظات الجلسة",
      "/settings": "اعرض الإعدادات الفعلية — غيّرها باستخدام /theme /keys /motion",
      "/stop": "أوقف الرد الحالي",
      "/exit": "غادر المحادثة",
    },
    commandError: "واجه خطأ.",
    recovery: {
      model: "الحل: اكتب /model لاختيار نموذج، أو شغّل `omega models` لعرض القائمة.",
      sandbox: "الحل: اكتب /sandbox لمعرفة المسموح، أو /mode لتغيير وضع الصلاحيات.",
      auth: "الحل: اكتب /login لتسجيل الدخول مجددًا أو اختيار مفتاح API.",
      network: "الحل: تحقق من اتصال الإنترنت وحاول مرة أخرى.",
      usage: "جرّب /help {token} لمعرفة طريقة الاستخدام.",
    },
  },
};

const LOCALE_ALIASES: Readonly<Record<string, OmegaLocale>> = {
  en: "en",
  es: "es",
  pt: "pt-BR",
  "pt-br": "pt-BR",
  fr: "fr",
  de: "de",
  ja: "ja",
  ko: "ko",
  zh: "zh-CN",
  "zh-cn": "zh-CN",
  "zh-hans": "zh-CN",
  hi: "hi",
  ar: "ar",
};

export function normalizeOmegaLocale(value?: string): OmegaLocale {
  const candidate = value
    ?.trim()
    .split(/[,:]/u, 1)[0]
    ?.replace(/\..*$/u, "")
    .replace(/@.*$/u, "")
    .replace(/_/gu, "-")
    .toLowerCase();
  if (candidate === undefined || candidate.length === 0) {
    return "en";
  }
  return LOCALE_ALIASES[candidate] ?? LOCALE_ALIASES[candidate.split("-", 1)[0] ?? ""] ?? "en";
}

/**
 * The locale for TUI copy and the model's reply language. An explicit `/language` or config preference
 * wins; `auto` (or none) falls back to OMEGA_LOCALE and then the operating-system locale.
 */
export function resolveOmegaLocale(
  env: NodeJS.ProcessEnv = process.env,
  preference?: string,
): OmegaLocale {
  const explicit = preference === undefined ? undefined : normalizeChatLocale(preference);
  if (explicit !== undefined && explicit !== "auto") return normalizeOmegaLocale(explicit);
  for (const key of ["OMEGA_LOCALE", "LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"]) {
    const value = env[key];
    if (
      value !== undefined &&
      value.trim().length > 0 &&
      value.toLowerCase() !== "c" &&
      value.toLowerCase() !== "posix"
    ) {
      const locale = normalizeOmegaLocale(value);
      if (locale !== "en" || /^en(?:[-_]|$)/iu.test(value)) {
        return locale;
      }
    }
  }
  return "en";
}

export function localeDisplayName(
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string | undefined {
  const normalized = normalizeOmegaLocale(locale);
  return normalized === "en" ? undefined : COPY[normalized].languageName;
}

export function localeReplyInstruction(
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string | undefined {
  const normalized = normalizeOmegaLocale(locale);
  return normalized === "en" ? undefined : COPY[normalized].replyInstruction;
}

export function localizedCommandSummary(
  token: string,
  fallback: string,
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string {
  return COPY[normalizeOmegaLocale(locale)].commandSummaries[token] ?? fallback;
}

export function localizedCommandErrorHeading(
  token: string,
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string {
  return `${token} ${COPY[normalizeOmegaLocale(locale)].commandError}`;
}

export function localizedSlashRecovery(
  recovery: SlashFailureRecovery,
  token: string,
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string {
  return COPY[normalizeOmegaLocale(locale)].recovery[recovery].replace("{token}", token);
}
