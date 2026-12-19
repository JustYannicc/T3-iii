import type { ClaudeSettings, ResolvedProviderInstanceEnvironment } from "@t3tools/contracts";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readClaudeLaunchArgSettings } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { mergeClaudeProcessEnvironment } from "./ClaudeHome.ts";
import {
  claudeLaunchArgParseOptions,
  claudeSettingsPaths,
  findRepositoryRoot,
  resolveClaudeConfigDirPath,
} from "./ClaudeSkills.ts";

const KEY_VARIABLES = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;
// Any of these, set anywhere but the instance's own variables, can change where requests go or
// what credential they carry, so their presence alone ends the proof.
const ROUTE_VARIABLES = [
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
const PINNED_VARIABLES = [...KEY_VARIABLES, "ANTHROPIC_BASE_URL"] as const;

/**
 * The dispatch priority opt-in: the instance's own `ANTHROPIC_CUSTOM_HEADERS` holding exactly one
 * `X-Signalbox-Priority: normal` line. It labels requests without moving them or adding a
 * credential, so it alone may stay; any other header could.
 */
const isPriorityOptIn = (value: string) => {
  const lines = value.split("\n").filter((line) => line.trim() !== "");
  const [line] = lines;
  if (line === undefined || lines.length !== 1) return false;
  const separator = line.indexOf(":");
  return (
    separator > 0 &&
    line.slice(0, separator).trim().toLowerCase() === "x-signalbox-priority" &&
    line
      .slice(separator + 1)
      .trim()
      .toLowerCase() === "normal"
  );
};

const decodeSettingsLayer = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

export interface ClaudeClientCredential {
  readonly baseUrl: string;
  readonly header: "authorization" | "x-api-key";
  readonly key: string;
}

export type ClaudeClientBinding =
  | { readonly _tag: "Bound"; readonly credential: ClaudeClientCredential }
  | { readonly _tag: "Refused"; readonly reason: string };

const refuse = (reason: string): ClaudeClientBinding => ({ _tag: "Refused", reason });

/**
 * The key and endpoint a Claude instance sends model requests with, proven only from its own T3
 * variables. Any settings file or launch argument that could replace either refuses the proof, so
 * the key never goes to a destination the instance does not already send it to. With `cwd`, the
 * project's own Claude settings are checked too, as the CLI reads them for a turn there.
 */
export const resolveClaudeClientBinding = Effect.fn("resolveClaudeClientBinding")(
  function* (input: {
    readonly settings: ClaudeSettings;
    readonly environment: ResolvedProviderInstanceEnvironment;
    readonly hostEnvironment: NodeJS.ProcessEnv;
    readonly cwd?: string | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const explicit = new Map(input.environment.map((variable) => [variable.name, variable.value]));
    const merged = yield* mergeClaudeProcessEnvironment(
      input.settings,
      input.environment,
      input.hostEnvironment,
    );
    const keys = KEY_VARIABLES.filter((name) => (merged[name]?.trim() ?? "") !== "");
    if (keys.length !== 1) {
      return refuse(
        keys.length === 0
          ? "The instance sets no ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY."
          : "The instance sets both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY.",
      );
    }
    const keyName = keys[0]!;
    const key = explicit.get(keyName)?.trim() ?? "";
    const baseUrl = explicit.get("ANTHROPIC_BASE_URL")?.trim() ?? "";
    if (key === "" || key !== merged[keyName]?.trim()) {
      return refuse(`${keyName} is not one of the instance's own variables.`);
    }
    if (baseUrl === "")
      return refuse("ANTHROPIC_BASE_URL is not one of the instance's own variables.");
    const customHeaders = merged.ANTHROPIC_CUSTOM_HEADERS ?? "";
    if (
      ROUTE_VARIABLES.some(
        (name) => name !== "ANTHROPIC_CUSTOM_HEADERS" && (merged[name]?.trim() ?? "") !== "",
      ) ||
      (customHeaders.trim() !== "" &&
        (explicit.get("ANTHROPIC_CUSTOM_HEADERS") !== customHeaders ||
          !isPriorityOptIn(customHeaders)))
    ) {
      return refuse("The instance environment sets a variable that can reroute its requests.");
    }

    const pinned: Record<string, string | undefined> = {
      ANTHROPIC_BASE_URL: baseUrl,
      [keyName]: key,
    };
    const overrides = (layer: Record<string, unknown>) => {
      if (layer.apiKeyHelper !== undefined) return true;
      const env = layer.env;
      if (env === undefined) return false;
      if (typeof env !== "object" || env === null || Array.isArray(env)) return true;
      const values = env as Record<string, unknown>;
      return (
        ROUTE_VARIABLES.some((name) => values[name] !== undefined) ||
        PINNED_VARIABLES.some(
          (name) =>
            values[name] !== undefined &&
            (typeof values[name] !== "string" || values[name].trim() !== (pinned[name] ?? "")),
        )
      );
    };

    const launchSettings = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions)
      .flags.settings;
    if (launchSettings !== undefined && launchSettings !== null) {
      const value = launchSettings.trim();
      const home = yield* HostProcess.HomeDirectory;
      if (!value.startsWith("{") && !path.isAbsolute(expandHomePath(value, home))) {
        return refuse("A project-relative --settings launch argument can replace the credential.");
      }
      const layer = yield* readClaudeLaunchArgSettings({
        settings: input.settings,
        cwd: null,
        fileSystem,
        path,
      }).pipe(Effect.option);
      if (layer._tag === "None" || (layer.value !== undefined && overrides(layer.value as never))) {
        return refuse(
          "The --settings launch argument replaces or hides the credential or endpoint.",
        );
      }
    }

    const configDir = yield* resolveClaudeConfigDirPath(input.settings, merged, input.cwd);
    const repositoryRoot = input.cwd ? yield* findRepositoryRoot(input.cwd) : undefined;
    const files = claudeSettingsPaths(
      path,
      configDir,
      input.cwd,
      yield* HostProcess.Platform,
      merged,
      repositoryRoot,
    );
    for (const file of files) {
      const exists = yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => true));
      if (!exists) continue;
      const layer = yield* fileSystem
        .readFileString(file)
        .pipe(Effect.flatMap(decodeSettingsLayer), Effect.option);
      if (layer._tag === "None" || overrides(layer.value)) {
        return refuse("A Claude settings file replaces or hides the credential or endpoint.");
      }
    }

    return {
      _tag: "Bound",
      credential: {
        baseUrl,
        header: keyName === "ANTHROPIC_AUTH_TOKEN" ? "authorization" : "x-api-key",
        key,
      },
    } satisfies ClaudeClientBinding;
  },
);
