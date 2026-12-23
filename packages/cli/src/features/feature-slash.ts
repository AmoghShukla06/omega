import {
  formatFeatureValue,
  getFeature,
  listFeatures,
  resetFeatures,
  resolveFeatureDefinition,
  undoFeatureReset,
  setFeature,
  type FeatureScope,
} from "./feature-catalog.js";

export interface FeaturesCommandResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly output: string;
  readonly changedKey?: string;
  readonly changedKeys?: readonly string[];
  readonly value?: boolean | string;
  readonly jsonReceipt?: Record<string, unknown>;
}

function parseFeatureCommandArgs(argv: readonly string[]): {
  readonly positional: readonly string[];
  readonly scope: FeatureScope;
  readonly json: boolean;
} {
  let scope: FeatureScope = "global";
  let json = false;
  const positional: string[] = [];
  for (const token of argv) {
    if (token === "--json") json = true;
    else if (token === "--global" || token === "--user") scope = "global";
    else if (token === "--project" || token === "--local" || token === "--all") {
      if (token === "--all") positional.push(token);
      else scope = "project";
    } else if (!token.startsWith("-")) positional.push(token);
    else throw new Error(`Unknown flag "${token}".`);
  }
  return { positional, scope, json };
}

export function runFeaturesCommand(
  argv: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly workspaceRoot?: string;
  } = {},
): FeaturesCommandResult {
  const env = options.env ?? process.env;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  let parsed: {
    readonly positional: readonly string[];
    readonly scope: FeatureScope;
    readonly json: boolean;
  };
  try {
    parsed = parseFeatureCommandArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      exitCode: 2,
      output: argv.includes("--json")
        ? `${JSON.stringify({ ok: false, error: message })}\n`
        : `${message}\n`,
    };
  }

  const head = parsed.positional[0]?.toLowerCase();
  const cmdOpts = { env, workspaceRoot };

  if (head === undefined || head === "list") {
    const items = listFeatures(cmdOpts);
    const receipt = {
      features: {
        protocol: "omega-chat-features/v0",
        count: items.length,
        items: items.map((item) => ({
          key: item.key,
          label: item.label,
          value: item.value,
          formatted: formatFeatureValue(item.value),
          source: item.source,
          defaultValue: item.defaultValue,
          values: item.allowedValues,
          description: item.description,
        })),
      },
    };
    if (parsed.json)
      return {
        ok: true,
        exitCode: 0,
        output: `${JSON.stringify(receipt)}\n`,
        jsonReceipt: receipt,
      };
    return {
      ok: true,
      exitCode: 0,
      jsonReceipt: receipt,
      output: [
        "Omega Features:",
        ...items.map(
          (item) =>
            `  ${item.key.padEnd(18)} ${formatFeatureValue(item.value).padEnd(10)} (${item.source})  ${item.description}`,
        ),
        "",
        "Toggle: omega features set <key> <on|off|value>  ·  Reset: omega features reset <key>",
        "",
      ].join("\n"),
    };
  }

  if (head === "show" || head === "get") {
    const key = parsed.positional[1];
    if (!key) {
      const msg = "Usage: omega features show <key>";
      return {
        ok: false,
        exitCode: 2,
        output: parsed.json ? `${JSON.stringify({ ok: false, error: msg })}\n` : `${msg}\n`,
      };
    }
    const state = getFeature(key, cmdOpts);
    if (state === undefined) {
      const msg = `Unknown feature "${key}". Run \`omega features list\` to inspect available keys.`;
      return {
        ok: false,
        exitCode: 1,
        output: parsed.json ? `${JSON.stringify({ ok: false, error: msg })}\n` : `${msg}\n`,
      };
    }
    const receipt = {
      features: {
        protocol: "omega-chat-features/v0",
        item: {
          key: state.key,
          label: state.label,
          value: state.value,
          formatted: formatFeatureValue(state.value),
          source: state.source,
          defaultValue: state.defaultValue,
          values: state.allowedValues,
          description: state.description,
        },
      },
    };
    if (parsed.json)
      return {
        ok: true,
        exitCode: 0,
        output: `${JSON.stringify(receipt)}\n`,
        jsonReceipt: receipt,
      };
    return {
      ok: true,
      exitCode: 0,
      jsonReceipt: receipt,
      output: [
        `Feature: ${state.key} (${state.label})`,
        `  value       : ${formatFeatureValue(state.value)} (source: ${state.source})`,
        `  default     : ${formatFeatureValue(state.defaultValue)}`,
        `  allowed     : ${state.allowedValues.join(" | ")}`,
        `  description : ${state.description}`,
        "",
      ].join("\n"),
    };
  }

  if (head === "reset") {
    const key = parsed.positional[1];
    if (!key) {
      const msg = "Usage: omega features reset <key|--all>";
      return {
        ok: false,
        exitCode: 2,
        output: parsed.json ? `${JSON.stringify({ ok: false, error: msg })}\n` : `${msg}\n`,
      };
    }
    const res = resetFeatures(key === "--all" ? "all" : key, { ...cmdOpts, scope: parsed.scope });
    if (!res.ok)
      return {
        ok: false,
        exitCode: 1,
        output: parsed.json
          ? `${JSON.stringify({ ok: false, error: res.reason })}\n`
          : `${res.reason}\n`,
      };
    const changedKeys = res.features.map((feature) => feature.key);
    if (changedKeys.length === 1) {
      const feature = res.features[0]!;
      const receipt = {
        features: {
          protocol: "omega-chat-features/v0",
          action: "reset",
          key: feature.key,
          keys: changedKeys,
          value: feature.value,
          formatted: formatFeatureValue(feature.value),
          files: res.files,
        },
      };
      return {
        ok: true,
        exitCode: 0,
        changedKey: feature.key,
        value: feature.value,
        jsonReceipt: receipt,
        output: parsed.json
          ? `${JSON.stringify(receipt)}\n`
          : `✓ feature ${feature.key} reset${feature.source === "default" ? ` to default (${formatFeatureValue(feature.value)})` : ` here; it is ${formatFeatureValue(feature.value)} from your ${feature.source === "project" ? "project" : "user"} settings`}\n`,
      };
    }
    const receipt = {
      features: {
        protocol: "omega-chat-features/v0",
        action: "reset",
        key: "all",
        keys: changedKeys,
        files: res.files,
        ...(res.perUser !== undefined ? { perUser: res.perUser } : {}),
      },
    };
    return {
      ok: true,
      exitCode: 0,
      changedKeys,
      jsonReceipt: receipt,
      output: parsed.json
        ? `${JSON.stringify(receipt)}\n`
        : `✓ reset ${changedKeys.length} features${res.perUser === undefined ? " to their defaults" : ` in this project; kept for you in every project, so not changed: ${res.perUser.join(", ")}`}\n`,
    };
  }

  if (head === "undo") {
    if (parsed.positional.length > 1) {
      const msg = "Usage: omega features undo [--json]";
      return {
        ok: false,
        exitCode: 2,
        output: parsed.json ? `${JSON.stringify({ ok: false, error: msg })}\n` : `${msg}\n`,
      };
    }
    const res = undoFeatureReset(cmdOpts);
    if (!res.ok) {
      return {
        ok: false,
        exitCode: 1,
        output: parsed.json
          ? `${JSON.stringify({ ok: false, error: res.reason })}\n`
          : `${res.reason}\n`,
      };
    }
    const receipt = { features: { protocol: "omega-chat-features/v0", action: "undo", ...res } };
    return {
      ok: true,
      exitCode: 0,
      changedKeys: res.keys,
      jsonReceipt: receipt,
      output: parsed.json
        ? `${JSON.stringify(receipt)}\n`
        : `✓ restored ${res.keys.length} feature(s) from reset #${res.entryId}\n`,
    };
  }

  let rawKey: string | undefined;
  let rawValue: string | undefined;
  if (head === "set") {
    const arg1 = parsed.positional[1];
    if (arg1 !== undefined && arg1.includes("=")) {
      const eq = arg1.indexOf("=");
      rawKey = arg1.slice(0, eq);
      rawValue = arg1.slice(eq + 1);
    } else {
      rawKey = arg1;
      rawValue = parsed.positional[2];
    }
  } else if (parsed.positional[0]!.includes("=")) {
    const eq = parsed.positional[0]!.indexOf("=");
    rawKey = parsed.positional[0]!.slice(0, eq);
    rawValue = parsed.positional[0]!.slice(eq + 1);
  } else if (parsed.positional.length === 1 && resolveFeatureDefinition(head) !== undefined) {
    return runFeaturesCommand(
      ["show", parsed.positional[0]!, ...(parsed.json ? ["--json"] : [])],
      options,
    );
  } else {
    rawKey = parsed.positional[0];
    rawValue = parsed.positional[1];
  }

  if (!rawKey || !rawValue) {
    const msg = "Usage: omega features set <key> <on|off|value>";
    return {
      ok: false,
      exitCode: 2,
      output: parsed.json ? `${JSON.stringify({ ok: false, error: msg })}\n` : `${msg}\n`,
    };
  }

  const setRes = setFeature(rawKey, rawValue, { ...cmdOpts, scope: parsed.scope });
  if (!setRes.ok)
    return {
      ok: false,
      exitCode: 1,
      output: parsed.json
        ? `${JSON.stringify({ ok: false, error: setRes.reason })}\n`
        : `${setRes.reason}\n`,
    };
  const receipt = {
    features: {
      protocol: "omega-chat-features/v0",
      action: "set",
      key: setRes.feature.key,
      value: setRes.feature.value,
      formatted: formatFeatureValue(setRes.feature.value),
      file: setRes.file,
    },
  };
  return {
    ok: true,
    exitCode: 0,
    changedKey: setRes.feature.key,
    value: setRes.feature.value,
    jsonReceipt: receipt,
    output: parsed.json
      ? `${JSON.stringify(receipt)}\n`
      : `✓ feature ${setRes.feature.key} → ${formatFeatureValue(setRes.feature.value)} (saved to ${setRes.file})\n`,
  };
}
