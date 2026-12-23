/**
 * The TUI side of the model registry: `/model add`, `/model edit <id> --context 1m`, `/models import`,
 * `/provider add`, `/provider discover <id>`, `/provider list` … run the same commands as `omega models …` and
 * `omega providers …` (models-registry-command.ts) and print their receipts in the transcript.
 *
 * When a form is missing what it needs (`/model add` alone, `/provider add` alone, `/models import` alone) it asks
 * for each piece inline: the question is a system line, the next line typed answers it. A slash command typed
 * instead cancels the prompt and runs as usual; `cancel` just cancels.
 *
 * Keys are never asked for here: the provider prompt asks for the NAME of an environment variable. An answer shaped
 * like a key is refused without being echoed or saved, and the person is told to keep it in the environment (or to
 * pipe it to `omega providers add … --key-stdin` in a shell, which stores it in the secret store).
 */
import { isEnvironmentVariableName } from "../../environment-variable-name.js";
import { looksLikeSecretValue } from "../credential-value.js";
import { baseUrlCharacterProblem, baseUrlProblem } from "../../connect/model-registry-overlay.js";
import { providerIdFromBaseUrl } from "../../models-registry-command.js";

export interface ModelRegistrySlashHost {
  /** Echo what the person typed (an answer, or the command). */
  readonly echo: (text: string) => void;
  /** A system line (a question or a receipt). */
  readonly say: (text: string) => void;
  /** Run `models …` / `providers …` argv and return everything it printed. */
  readonly run: (argv: readonly string[]) => Promise<string>;
}

interface Question {
  readonly key: string;
  readonly ask: string;
  /** Undefined: an answer is required. A string: what Enter means. */
  readonly optional?: string;
  /** An error text for an unusable answer (the question is asked again), or undefined. */
  readonly check?: (
    answer: string,
    answers: Readonly<Record<string, string>>,
  ) => string | undefined;
  /** Do not echo the answer (it was refused as key-shaped, or echoing it adds nothing). */
  readonly quiet?: (answer: string) => boolean;
}

interface Wizard {
  readonly title: string;
  readonly questions: readonly Question[];
  readonly build: (answers: Readonly<Record<string, string>>) => readonly string[];
}

const KEY_SHAPED =
  "That looks like a key, not a variable name, so it was not shown or saved. Put the key in an environment variable and type the variable's NAME (or pipe the key to `omega providers add … --key-stdin` in a shell).";

function hasPositional(argv: readonly string[], from: number): boolean {
  for (let i = from; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      if (!arg.includes("=") && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) i += 1;
      continue;
    }
    return true;
  }
  return false;
}

function prices(answer: string): [string, string] | undefined {
  const parts = answer
    .trim()
    .split(/[\s,/]+/)
    .filter((part) => part !== "");
  if (
    parts.length !== 2 ||
    parts.some((part) => !Number.isFinite(Number(part)) || Number(part) < 0)
  )
    return undefined;
  return [parts[0]!, parts[1]!];
}

/** The prompts a registry slash form needs, or undefined when its argv already says enough to run. */
export function wizardFor(argv: readonly string[]): Wizard | undefined {
  const [family, sub] = argv;
  const rest = argv.slice(2);
  if (
    family === "models" &&
    sub === "add" &&
    (!hasPositional(argv, 2) ||
      !rest.some((arg) => arg === "--provider" || arg.startsWith("--provider=")))
  ) {
    const givenId = hasPositional(argv, 2) ? rest.find((arg) => !arg.startsWith("--")) : undefined;
    return {
      title: "Add a model to ~/.omega/models.json (cancel to stop)",
      questions: [
        ...(givenId === undefined
          ? [
              {
                key: "id",
                ask: "Model id? (exactly what the provider expects, e.g. gpt-9 or meta-llama/Llama-3.3-70B-Instruct)",
              },
            ]
          : []),
        {
          key: "provider",
          ask: "Provider? (a built-in vendor such as openai or anthropic, or a custom provider id)",
          check: (answer) =>
            /^[a-z0-9][a-z0-9._-]{0,63}$/.test(answer.toLowerCase())
              ? undefined
              : "A provider id is lower case letters, digits, '.', '_' or '-'.",
        },
        {
          key: "context",
          ask: "Context window in tokens? (e.g. 200k or 1m; Enter keeps the catalog's)",
          optional: "",
          check: (answer) =>
            answer === "" || /^\d+(\.\d+)?[kKmM]?$/.test(answer)
              ? undefined
              : "Type a token count such as 200000, 200k or 1m, or press Enter.",
        },
        {
          key: "price",
          ask: "Price per 1M tokens, input and output? (e.g. 3 15; Enter for price unknown)",
          optional: "",
          check: (answer) =>
            answer === "" || prices(answer) !== undefined
              ? undefined
              : "Type two numbers (USD per 1M input and output tokens), or press Enter.",
        },
      ],
      build: (answers) => {
        const price = prices(answers.price ?? "");
        return [
          "models",
          "add",
          givenId ?? answers.id!,
          ...rest.filter((arg) => arg !== givenId),
          "--provider",
          answers.provider!.toLowerCase(),
          ...(answers.context ? ["--context", answers.context] : []),
          ...(price !== undefined ? ["--input-price", price[0], "--output-price", price[1]] : []),
        ];
      },
    };
  }
  if (family === "models" && sub === "import" && !hasPositional(argv, 2)) {
    return {
      title:
        "Import models (OpenAI /v1/models, OpenRouter, models.dev or LiteLLM JSON) — cancel to stop",
      questions: [
        {
          key: "source",
          ask: "Import from? (an https:// URL or a local file)",
          check: (answer) =>
            answer.startsWith("http://") ? "Imports use https:// only." : undefined,
        },
        {
          key: "provider",
          ask: "File the models under which provider? (Enter: the one the source names)",
          optional: "",
        },
        {
          key: "sourceProvider",
          ask: "For models.dev or LiteLLM, which of their providers? (Enter to skip)",
          optional: "",
        },
      ],
      build: (answers) => [
        "models",
        "import",
        answers.source!,
        ...rest,
        ...(answers.provider ? ["--provider", answers.provider.toLowerCase()] : []),
        ...(answers.sourceProvider ? ["--source-provider", answers.sourceProvider] : []),
      ],
    };
  }
  if (
    family === "providers" &&
    sub === "add" &&
    !rest.some((arg) => arg === "--openai-compatible" || arg.startsWith("--openai-compatible="))
  ) {
    return {
      title: "Add an OpenAI-compatible provider to ~/.omega/models.json (cancel to stop)",
      questions: [
        {
          key: "baseUrl",
          ask: "Base URL? (OpenAI-compatible, e.g. https://api.example.com/v1 or http://localhost:8000/v1)",
          check: (answer) => baseUrlCharacterProblem(answer) ?? baseUrlProblem(answer),
        },
        { key: "id", ask: "Provider id? (Enter: from the host)", optional: "" },
        {
          key: "authEnv",
          ask: "Environment variable that holds its API key? (a NAME such as MY_PROVIDER_KEY — never the key; Enter for none)",
          optional: "",
          check: (answer) =>
            answer === "" || isEnvironmentVariableName(answer)
              ? undefined
              : looksLikeSecretValue(answer)
                ? KEY_SHAPED
                : "That is not a variable name (letters, digits and _, not starting with a digit).",
          quiet: (answer) => answer !== "" && !isEnvironmentVariableName(answer),
        },
        {
          key: "discover",
          ask: "List its models now (GET <base URL>/models)? [Y/n]",
          optional: "y",
          check: (answer) =>
            ["", "y", "yes", "n", "no"].includes(answer.toLowerCase())
              ? undefined
              : "Answer y or n.",
        },
      ],
      build: (answers) => [
        "providers",
        "add",
        "--openai-compatible",
        answers.baseUrl!,
        ...rest,
        "--id",
        answers.id ? answers.id.toLowerCase() : providerIdFromBaseUrl(answers.baseUrl!),
        ...(answers.authEnv ? ["--auth-env", answers.authEnv] : ["--keyless"]),
        ...(["", "y", "yes"].includes((answers.discover ?? "y").toLowerCase())
          ? ["--discover"]
          : []),
      ],
    };
  }
  const needsId =
    (family === "models" &&
      ["edit", "remove", "rm", "show", "hide", "unhide"].includes(sub ?? "")) ||
    (family === "providers" && ["discover", "remove", "rm"].includes(sub ?? ""));
  if (needsId && !hasPositional(argv, 2)) {
    return {
      title: `${family === "models" ? "/model" : "/provider"} ${sub} (cancel to stop)`,
      questions: [
        {
          key: "id",
          ask:
            family === "models"
              ? "Which model? (id, or provider/id)"
              : "Which custom provider? (its id)",
        },
      ],
      build: (answers) => [family!, sub!, answers.id!, ...rest],
    };
  }
  return undefined;
}

export interface ModelRegistrySlash {
  /** Run a registry slash form now, or start asking for what it is missing. */
  start(argv: readonly string[], typed?: string): void;
  /** Answer the open question with a submitted line. True when the line was consumed (an answer or a cancel). */
  answer(line: string): boolean;
  /** Whether a question is waiting for an answer. */
  pending(): boolean;
}

/** One per TUI session. `host` is read at each use, so it may close over state that changes. */
export function createModelRegistrySlash(host: () => ModelRegistrySlashHost): ModelRegistrySlash {
  let open:
    | { readonly wizard: Wizard; readonly answers: Record<string, string>; index: number }
    | undefined;

  const run = (argv: readonly string[]): void => {
    const h = host();
    void h
      .run(argv)
      .then((text) => {
        h.say(text.trimEnd() === "" ? "(done)" : text.trimEnd());
      })
      .catch((error: unknown) => {
        h.say(
          `model registry command failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      });
  };

  const askNext = (): void => {
    if (open === undefined) return;
    const question = open.wizard.questions[open.index];
    if (question === undefined) {
      const argv = open.wizard.build(open.answers);
      open = undefined;
      run(argv);
      return;
    }
    host().say(`  ${question.ask}`);
  };

  return {
    start(argv, typed) {
      const h = host();
      if (typed !== undefined) h.echo(typed);
      open = undefined;
      const wizard = wizardFor(argv);
      if (wizard === undefined) {
        run(argv);
        return;
      }
      open = { wizard, answers: {}, index: 0 };
      h.say(wizard.title);
      askNext();
    },
    answer(line) {
      if (open === undefined) return false;
      const h = host();
      const text = line.trim();
      if (text.startsWith("/")) {
        open = undefined;
        h.say("(prompt cancelled)");
        return false; // the slash command runs as usual
      }
      if (text.toLowerCase() === "cancel") {
        open = undefined;
        h.echo(text);
        h.say("Cancelled — nothing was changed.");
        return true;
      }
      const question = open.wizard.questions[open.index]!;
      const quiet = question.quiet?.(text) === true;
      if (!quiet) h.echo(text === "" ? "(Enter)" : text);
      if (text === "" && question.optional === undefined) {
        h.say("  An answer is needed here (or type cancel).");
        askNext();
        return true;
      }
      const problem = question.check?.(text, open.answers);
      if (problem !== undefined) {
        h.say(`  ${problem}`);
        askNext();
        return true;
      }
      open.answers[question.key] = text === "" ? (question.optional ?? "") : text;
      open.index += 1;
      askNext();
      return true;
    },
    pending() {
      return open !== undefined;
    },
  };
}

/**
 * Run registry argv in-process and capture what it prints (the TUI host's default `run`). `sessionProvider` is the
 * provider the chat runs on: `/model edit <id>` with no `--provider` edits that provider's model.
 */
export async function runModelRegistryArgv(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly sessionProvider?: string;
  } = {},
): Promise<string> {
  let text = "";
  const sink = {
    write: (chunk: string) => {
      text += chunk;
      return true;
    },
  };
  const io = {
    stdout: sink,
    stderr: sink,
    // The TUI owns the terminal's input: `--key-stdin` reads nothing here and says to pipe the key in a shell.
    readStdin: async () => "",
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.sessionProvider !== undefined ? { sessionProvider: options.sessionProvider } : {}),
  };
  const { isProvidersRegistryInvocation, modelsRegistryCommand, providersRegistryCommand } =
    await import("../../models-registry-command.js");
  if (argv[0] === "models") {
    await modelsRegistryCommand(argv.slice(1), io);
  } else if (isProvidersRegistryInvocation(argv.slice(1), io)) {
    await providersRegistryCommand(argv.slice(1), io);
  } else {
    const { providersCommand } = await import("../../providers/providers-command.js");
    await providersCommand(argv.slice(1).length > 0 ? argv.slice(1) : ["list"], {
      stdout: sink,
      stderr: sink,
      readStdin: io.readStdin,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
  }
  return text;
}
