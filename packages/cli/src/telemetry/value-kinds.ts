/**
 * @module telemetry/value-kinds
 *
 * What a telemetry property may hold. Every property in schema.ts has one of these kinds, and a value of any other kind
 * is dropped, never cut and sent. Text is accepted only from a fixed list of Omega's own names or in a fixed shape, so
 * nothing a person wrote, and no answer of a model, fits.
 */
import { regExpExec, regExpTest } from "../own-fields.js";

export type TelemetryValueKind =
  | { readonly kind: "yes-no" }
  | { readonly kind: "number" }
  /** One of a fixed list. An empty list refuses everything: nothing sends the property yet. */
  | { readonly kind: "one-of"; readonly values: ReadonlySet<string> }
  /** A list; members outside `values` are left out. */
  | { readonly kind: "list-of"; readonly values: ReadonlySet<string>; readonly max: number }
  | { readonly kind: "shape"; readonly fits: (value: string) => boolean }
  /** The message or stack of a crash. crash-scrub.ts scrubs it before it gets here. */
  | { readonly kind: "crash-text"; readonly max: number };

export const YES_NO: TelemetryValueKind = { kind: "yes-no" };
export const NUMBER: TelemetryValueKind = { kind: "number" };
export const oneOf = (values: Iterable<string>): TelemetryValueKind => ({
  kind: "one-of",
  values: new Set(values),
});
export const listOf = (values: Iterable<string>, max: number): TelemetryValueKind => ({
  kind: "list-of",
  values: new Set(values),
  max,
});
export const shape = (pattern: RegExp): TelemetryValueKind => ({
  kind: "shape",
  fits: (value) => regExpTest(pattern, value),
});
export const crashText = (max: number): TelemetryValueKind => ({ kind: "crash-text", max });

/** `value` when it is of `kind`, else undefined. No kind (a property nobody declared) accepts nothing. */
export function acceptTelemetryValue(
  kind: TelemetryValueKind | undefined,
  value: unknown,
): string | number | boolean | readonly string[] | undefined {
  switch (kind?.kind) {
    case "yes-no":
      return typeof value === "boolean" ? value : undefined;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    case "one-of":
      return typeof value === "string" && kind.values.has(value) ? value : undefined;
    case "list-of":
      if (!Array.isArray(value)) return undefined;
      return value
        .filter((item): item is string => typeof item === "string" && kind.values.has(item))
        .slice(0, kind.max);
    case "shape":
      return typeof value === "string" && kind.fits(value) ? value : undefined;
    case "crash-text": {
      const text = typeof value === "string" ? value.trim().slice(0, kind.max) : "";
      return text.length > 0 ? text : undefined;
    }
    default:
      return undefined;
  }
}

/** The random id of an install (`installId`), an event or a session. */
export const TELEMETRY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const RELEASE_VERSION =
  /^v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:-(?:dev|alpha|beta|rc|next|canary|nightly|test)(?:\.?\d{1,14}){0,3})?$/u;
/** A language tag as an operating system writes it: `en-US`, `zh-Hant-TW`, `es-419`. */
export const LOCALE_TAG = /^(?:unknown|[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?)$/u;
export const FINGERPRINT = /^[0-9a-f]{16}$/u;
/** The class name of an error, in the shape crash-scrub.ts allows. */
export const ERROR_CLASS_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

/** The backends and providers Omega ships. A provider the user named in their own configuration is not one of them. */
export const KNOWN_PROVIDERS = words(`
  echo gateway vertex claude-code injected anthropic openai openai-chatgpt google groq openrouter poe xai deepseek mistral
  qwen moonshot zai nvidia together fireworks cerebras perplexity ollama lmstudio huggingface baseten nebius upstage ai21
  siliconflow sarvam deepinfra sambanova aimlapi clova featherless telnyx apertis doubleword github-copilot
  snowflake-cortex opencode azure gitlab digitalocean
`);

/** Omega's own chat tools. The tools of MCP servers, connectors, skills and forged tools are not among them. */
export const KNOWN_TOOLS = words(`
  file_read file_list file_search file_write file_delete file_move edit_file find_files grep view_image
  shell shell_output shell_kill terminal_exec bash exec run_command code_act code_interpreter
  web_search web_fetch web_fetch_many fetch_url wide_research extract_pdf extract_spreadsheet parse_csv
  remember recall forget session_search workspace_search workspace_snapshot memory_status
  tool_search search_tools describe_tool call_tool compose_tool sync_tools search_connectors load_skill
  forge_tool improve_tool write_todos ask_agent ask_agent_result
  verify_list_dir verify_read_file verify_shell verify_tree run_orchestration_script
  plan_task_tree dispatch_task_tree run_task_tree drive_task_tree advance_task_tree inspect_task_tree task_tree_receipts
  continue_task_tree run_task_tree_direct run_task_tree_elastic run_task_tree_society
  start_background_task continue_background_task inspect_background_tasks request_background_merge
  delegate_to_society schedule_task organism_status workflow_status society_status framework_status harness_status
  realtime_status safety_status tooling_status component_status
  subagent_spawn subagent_result subagent_session_start subagent_session_status subagent_session_cancel
  subagent_session_replay team_create team_delete team_get team_list team_revisions team_run team_update
  browser_activate_tab browser_click browser_close_tab browser_console_messages browser_dom_query browser_drag
  browser_fill_form browser_handle_dialog browser_hover browser_links browser_list_tabs browser_navigate
  browser_network_requests browser_open browser_press_key browser_read_record browser_scroll browser_select
  browser_snapshot browser_table_aggregate browser_type browser_type_secret browser_upload_file browser_wait
  browser_wait_for_download
  computer_click computer_cursor_position computer_drag computer_hold_key computer_key computer_move computer_open_app
  computer_open_url computer_screenshot computer_scroll computer_type computer_wait computer_zoom
`);

/** Omega's own chat commands. A command from a skill, an extension or a saved workflow is not one, nor is a mistyped one. */
export const KNOWN_CHAT_COMMANDS: ReadonlySet<string> = new Set(
  [
    ...words(`
  ? about acceptance access accessibility actions activity add add-dir address after after-turn again agent agents
  allowed-tools android animation answer app approve apps architect archive ask attach audit auth autofix-pr autonomy backend
  background bashes batch bg billing blame blocked blockers branch browser btw bug cancel cancel-task capabilities capability
  cd changelog channel channels cheatsheet checkpoint chrome claude-api clear cloud cls cockpit code code-review color
  commands commit compact compat components compress config connect connections connectors context continue continue-task copy
  copy-context correct cost credits daily-driver dashboard debug debug-config deep-research delegate delete desktop details
  diff disable docs doctor dogfood dogfood-tty dream drop effort enable eval evidence every evolve exit experimental export
  extensions extra-usage fast feature features feedback fewer-permission-prompts find first-task focus forge forged forget
  fork framework get-started getstarted git glance goal handoff handover hardware-cursor health heapdump help history home hooks ide image ime
  import indicator init insights install-github-app install-slack-app instructions ios keybindings keymap keys last last-reply
  learn learned left links lint load loading login logout loop ls m1 m1-blockers m1-progress m1-release map map-refresh manage mcp memories
  memory mention menu merge-task messaging messaging-setup messaging-status migrate mobile mode model models modelswitch
  motion new next next-step notifications notify-status now offload onboard onboarding output-style overview parity passes
  paste pause perm-profile permission-mode permission-profile permissions personality pin plan platforms plugin plugins
  powerup pr-comments pr_comments presence privacy privacy-settings proactive processes profile profiles progress project-instructions
  prompts provider providers ps q queue queued quickstart quit radio raw rc read-only readiness readonly realtime recall
  recap recipe redo regenerate release release-notes release-status reliability reload-plugins reload-skills remaining
  remember remote remote-control remote-env remotes rename report-bug rerun reset resources response restart-chat resume
  resume-task retry retry-start review review-comments rewind rollback route routes routines routing rules run
  run-skill-generator safety sandbox sandbox-add-read-dir save schedule schedules scripts scroll-speed search secret
  security-review send-held sessions settings setup setup-bedrock setup-vertex share shell-setup ship shortcuts side signin
  signout simplify skills skin society society-config society-mode society-settings society_mode societyconfig societymode
  spinner start start-here stats status statusline steer stickers stop stop-task style subscribe summary talk task task-tree
  tasks team-onboarding teleport terminal-setup test theme think title today todo todos token tokens tools tour tp traces
  trajectdb transcript trust tty-check tui turn-queue ultraplan ultrareview unarchive undo unpin upgrade usage usage-credits
  verbose verbosity verify vim voice web-setup webhooks whatsnew why wiring workflow workflow-approve workflow-mode workflows
  working yolo
`),
  ].map((name) => `/${name}`),
);

/** The terminals Omega names, as `TERM_PROGRAM` or `TERM` spell them. */
export const KNOWN_TERMINALS = words(`
  unknown Apple_Terminal iTerm.app vscode ghostty WezTerm Hyper WarpTerminal Tabby rio zed tmux mintty kitty
  alacritty foot linux dumb ansi cygwin xterm xterm-color xterm-16color xterm-256color xterm-direct xterm-kitty xterm-ghostty
  screen screen-256color screen.xterm-256color tmux-256color rxvt rxvt-unicode rxvt-unicode-256color konsole
  konsole-256color vt100 vt220 st-256color wezterm
`);

/** The words public model ids are made of: families, makers, sizes and variants. */
const MODEL_WORDS = words(`
  claude opus sonnet haiku fable instant gpt chatgpt oss codex sol terra astra luna davinci
  gemini gemma flash pro ultra nano mini lite deepseek chat reasoner coder prover qwen qwq qvq max plus turbo long vl omni
  audio kimi moonshot moonshotai glm zai org minimax minimaxai mistral mistralai mixtral ministral magistral codestral
  devstral pixtral large medium small tiny llama meta maverick scout guard grok xai fast code build command cohere aya north
  jamba labs nova amazon micro premier titan phi microsoft nemotron nvidia super sonar perplexity deep research reasoning
  solar upstage hcx hyperclova clova sarvam yi ernie hunyuan tencent seed doubao bytedance step stepfun granite ibm olmo
  allenai tulu smollm falcon exaone dbrx hermes nousresearch dolphin starcoder codellama internlm baichuan big pickle duo
  omega default echo local model azure deployment
  free preview latest exp experimental beta instruct base it thinking non high low xhigh minimal search realtime transcribe
  tts image vision embedding customtools live versatile distill hf awq gptq gguf mlx quant bit bf fp int
  maas us eu apac global anthropic openai google groq fireworks accounts models together unsloth ollama library e k l m r s v
`);
const MODEL_SEPARATORS = /[-/.:@_]/u;
const MODEL_NUMBER = /^(?:[a-z]?\d{1,4}(?:x\d{1,3})?[a-z]?|\d{6}|\d{8})$/u;
const MODEL_WORD_AND_NUMBER = /^([a-z]+?)(?:\d{1,4}[a-z]?)?$/u;

/**
 * Whether `value` is a public model id: made only of the words above and version numbers, as in
 * `claude-opus-4-5-20251101` or `meta-llama/Llama-3.3-70B-Instruct`. The name a person gave a model, a deployment, a
 * fine-tune or a file holds a word that is not on the list, and is refused.
 */
export function isPublicModelId(value: string): boolean {
  if (value.length > 100) return false;
  let known = 0;
  for (const part of value.toLowerCase().split(MODEL_SEPARATORS)) {
    if (regExpTest(MODEL_NUMBER, part)) continue;
    const word = regExpExec(MODEL_WORD_AND_NUMBER, part)?.[1];
    if (word === undefined || !MODEL_WORDS.has(word)) return false;
    known += 1;
  }
  return known > 0 || regExpTest(/^o\d(?:-|$)/u, value);
}
export const MODEL_ID: TelemetryValueKind = { kind: "shape", fits: isPublicModelId };
