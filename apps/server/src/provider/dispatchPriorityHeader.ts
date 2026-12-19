import type { DispatchPriority } from "@t3tools/provider-core/server/ProviderAdapter";

import { customClaudeApiEndpointHost } from "./Drivers/ClaudeSkills.ts";

/**
 * T3 relabels this header per turn only where the user already sends it with the value
 * `normal` to an explicitly configured custom endpoint. Any other value, such as `low` for
 * spare-capacity work, is the user's and stays as configured.
 */
const DISPATCH_PRIORITY_HEADER = "X-Signalbox-Priority";
const OPT_IN_VALUE = "normal";

const isPriorityHeader = (name: string) =>
  name.trim().toLowerCase() === DISPATCH_PRIORITY_HEADER.toLowerCase();

/** `ANTHROPIC_CUSTOM_HEADERS` (one `Name: value` per line) with the priority line set. */
export function claudeCustomHeadersWithPriority(
  configured: string,
  priority: DispatchPriority,
): string | undefined {
  const lines = configured.split("\n");
  const matches = lines.flatMap((line, index) => {
    const separator = line.indexOf(":");
    return separator > 0 && isPriorityHeader(line.slice(0, separator)) ? [index] : [];
  });
  const [index] = matches;
  if (index === undefined || matches.length !== 1) return undefined;
  const line = lines[index] ?? "";
  const separator = line.indexOf(":");
  if (
    line
      .slice(separator + 1)
      .trim()
      .toLowerCase() !== OPT_IN_VALUE
  )
    return undefined;
  return lines
    .map((other, at) => (at === index ? `${line.slice(0, separator)}: ${priority}` : other))
    .join("\n");
}

/**
 * The instance's own `ANTHROPIC_CUSTOM_HEADERS` when it opts in: the instance sets it and a
 * custom `ANTHROPIC_BASE_URL` itself, so inherited host variables never opt in.
 */
export function claudeDispatchHeaderTemplate(input: {
  readonly instanceVariableNames: ReadonlySet<string>;
  readonly environment: NodeJS.ProcessEnv;
}): string | undefined {
  const { instanceVariableNames, environment } = input;
  if (
    !instanceVariableNames.has("ANTHROPIC_BASE_URL") ||
    !instanceVariableNames.has("ANTHROPIC_CUSTOM_HEADERS") ||
    customClaudeApiEndpointHost(environment.ANTHROPIC_BASE_URL) === undefined
  ) {
    return undefined;
  }
  const configured = environment.ANTHROPIC_CUSTOM_HEADERS;
  return configured !== undefined &&
    claudeCustomHeadersWithPriority(configured, OPT_IN_VALUE) !== undefined
    ? configured
    : undefined;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The per-thread Codex config key and value that relabel the selected model provider, from
 * `config/read`. Only a custom provider (one with its own `base_url`) that sends the header as
 * `normal` through `http_headers`, and not also through `env_http_headers`, opts in.
 */
export function codexDispatchHeaderConfig(
  config: unknown,
  priority: DispatchPriority,
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(config)) return undefined;
  const providerId = config.model_provider;
  const providers = config.model_providers;
  if (typeof providerId !== "string" || providerId.includes(".") || !isRecord(providers)) {
    return undefined;
  }
  const provider = providers[providerId];
  if (!isRecord(provider) || typeof provider.base_url !== "string") return undefined;
  const headers = isRecord(provider.http_headers) ? provider.http_headers : {};
  const matches = Object.keys(headers).filter(isPriorityHeader);
  const [name] = matches;
  if (
    name === undefined ||
    matches.length !== 1 ||
    name.includes(".") ||
    typeof headers[name] !== "string" ||
    headers[name].trim().toLowerCase() !== OPT_IN_VALUE ||
    (isRecord(provider.env_http_headers) &&
      Object.keys(provider.env_http_headers).some(isPriorityHeader))
  ) {
    return undefined;
  }
  return { [`model_providers.${providerId}.http_headers.${name}`]: priority };
}
