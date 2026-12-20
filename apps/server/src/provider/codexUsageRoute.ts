import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { iiiLimitsUrlForV1Base } from "../usage/iiiLimits.ts";

/** Where a Codex custom provider sends its model requests, and which variable holds the key. */
export interface CodexUsageRoute {
  readonly providerId: string;
  readonly baseUrl: string;
  readonly limitsUrl: string;
  readonly envKey: string;
}

export type CodexUsageRouteResult =
  | { readonly _tag: "Route"; readonly route: CodexUsageRoute }
  | { readonly _tag: "Refused"; readonly reason: string };

export const refusedCodexUsageRoute = (reason: string): CodexUsageRouteResult => ({
  _tag: "Refused",
  reason,
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEmpty = (value: unknown) =>
  value === null || (isRecord(value) && Object.keys(value).length === 0);

// Keys that only tune how requests to `base_url` are made; a null value is always allowed.
const TUNING_KEYS = new Set([
  "name",
  "env_key_instructions",
  "wire_api",
  "request_max_retries",
  "stream_max_retries",
  "stream_idle_timeout_ms",
  "websocket_connect_timeout_ms",
  "supports_websockets",
  "supports_standalone_web_search",
]);
const CAPABILITIES = new Set(["cyber_access_programs", "external_web_access", "remote_compaction"]);

const isPriorityOptIn = (headers: unknown) => {
  if (isEmpty(headers)) return true;
  if (!isRecord(headers)) return false;
  const entries = Object.entries(headers);
  const [entry] = entries;
  return (
    entries.length === 1 &&
    entry !== undefined &&
    entry[0].trim().toLowerCase() === "x-signalbox-priority" &&
    typeof entry[1] === "string" &&
    entry[1].trim().toLowerCase() === "normal"
  );
};

function allowedProviderValue(key: string, value: unknown, origin: string): boolean {
  switch (key) {
    case "http_headers":
      return isPriorityOptIn(value);
    case "query_params":
    case "env_http_headers":
      return isEmpty(value);
    case "requires_openai_auth":
      return value === false;
    case "capabilities":
      return (
        isRecord(value) &&
        Object.entries(value).every(
          ([name, flag]) => CAPABILITIES.has(name) && (flag === null || typeof flag === "boolean"),
        )
      );
    // Codex sends the provider's key to these too, so only base_url's own origin keeps it
    // within the gateway the key already goes to.
    case "model_catalog_url":
    case "usage_url":
      return typeof value === "string" && URL.parse(value)?.origin === origin;
    default:
      return false;
  }
}

/** T3 Code never runs a provider's auth command, so it has no key it may send. */
export const CODEX_AUTH_COMMAND_REFUSAL =
  "The provider gets its key from an auth command, which T3 Code does not run. Give it an env_key instead to read iii limits.";

/**
 * The route of Codex's selected custom provider in a `config/read` config, proven only when
 * nothing in the provider can send another credential or change where requests go. Any key
 * this does not know refuses, so a newer Codex field cannot slip through.
 */
export function codexUsageRoute(config: unknown): CodexUsageRouteResult {
  if (!isRecord(config)) return refusedCodexUsageRoute("Codex did not report its config.");
  const providerId = config.model_provider;
  if (typeof providerId !== "string" || providerId === "openai" || providerId.includes(".")) {
    return refusedCodexUsageRoute("Codex does not use a custom model provider.");
  }
  const provider = isRecord(config.model_providers)
    ? config.model_providers[providerId]
    : undefined;
  if (!isRecord(provider)) {
    return refusedCodexUsageRoute("Codex's model provider has no configuration.");
  }
  // Named first: such a provider often has no env_key, which would hide the real reason.
  if (provider.auth !== undefined && provider.auth !== null) {
    return refusedCodexUsageRoute(CODEX_AUTH_COMMAND_REFUSAL);
  }
  const baseUrl = typeof provider.base_url === "string" ? provider.base_url : "";
  const limitsUrl = iiiLimitsUrlForV1Base(baseUrl);
  if (limitsUrl === undefined) {
    return refusedCodexUsageRoute(
      "The provider's base_url must be HTTPS (or HTTP on loopback) ending in /v1, without credentials, query or fragment.",
    );
  }
  const base = limitsUrl.slice(0, -"/iii/limits".length);
  const envKey = provider.env_key;
  if (typeof envKey !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
    return refusedCodexUsageRoute("The provider has no valid env_key.");
  }
  for (const [key, value] of Object.entries(provider)) {
    if (value === null || key === "base_url" || key === "env_key" || TUNING_KEYS.has(key)) {
      continue;
    }
    const allowed = allowedProviderValue(key, value, new URL(base).origin);
    if (!allowed) {
      return refusedCodexUsageRoute(
        `The provider's ${key} can change the credential or where requests go.`,
      );
    }
  }
  return { _tag: "Route", route: { providerId, baseUrl: base, limitsUrl, envKey } };
}

/**
 * `later` only when it is the route `earlier` proved. Codex keeps sending with the earlier one,
 * as a turn does with its thread's load, so any difference leaves the route unknown.
 */
export const confirmedCodexUsageRoute = (
  earlier: CodexUsageRouteResult,
  later: CodexUsageRouteResult,
  reason: string,
): CodexUsageRouteResult =>
  earlier._tag === "Route" &&
  later._tag === "Route" &&
  codexUsageRouteId(earlier.route) === codexUsageRouteId(later.route)
    ? later
    : refusedCodexUsageRoute(reason);

/** Equal for routes that send the same variable's key to the same limits URL. */
export const codexUsageRouteId = (route: CodexUsageRoute) =>
  [route.providerId, route.limitsUrl, route.envKey].join("\u0000");

const LoadedThread = Schema.Struct({ cwd: Schema.String, modelProvider: Schema.String });
const decodeLoadedThread = Schema.decodeUnknownOption(LoadedThread);

/**
 * The route a native thread load pinned: the config read for `cwd`, only when Codex confirms it
 * loaded the thread in that same cwd with that provider. Anything else is unknown, so refused.
 */
export function codexLoadedUsageRoute(input: {
  readonly cwd: string | null | undefined;
  readonly config: unknown;
  readonly response: unknown;
}): CodexUsageRouteResult {
  const loaded = Option.getOrUndefined(decodeLoadedThread(input.response));
  if (input.cwd == null || loaded === undefined || loaded.cwd !== input.cwd) {
    return refusedCodexUsageRoute("The config the thread loaded with is unknown.");
  }
  const result = codexUsageRoute(input.config);
  return result._tag === "Route" && result.route.providerId !== loaded.modelProvider
    ? refusedCodexUsageRoute("The thread loaded with another model provider.")
    : result;
}

/**
 * What a Codex instance's last machine-level probe proved: the route, and the instance's own
 * value of its `env_key` when that is the value Codex reads. Server-side only.
 */
export class CodexUsageRouteEvidence {
  readonly route: CodexUsageRouteResult;
  readonly key: Redacted.Redacted<string> | undefined;
  constructor(route: CodexUsageRouteResult, key: Redacted.Redacted<string> | undefined) {
    this.route = route;
    this.key = key;
  }
}

/**
 * Evidence from one probe's route. Codex reads `env_key` from its own environment, so only the
 * instance's own variable counts, and only when the merged environment actually carries it.
 */
export function codexUsageRouteEvidence(
  route: CodexUsageRouteResult | undefined,
  environment: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  processEnv: NodeJS.ProcessEnv,
): CodexUsageRouteEvidence {
  const result = route ?? refusedCodexUsageRoute("Codex could not report its config.");
  const envKey = result._tag === "Route" ? result.route.envKey : undefined;
  const key =
    envKey === undefined
      ? undefined
      : environment.find((variable) => variable.name === envKey)?.value;
  return new CodexUsageRouteEvidence(
    result,
    envKey !== undefined && key?.trim() && processEnv[envKey] === key
      ? Redacted.make(key)
      : undefined,
  );
}
