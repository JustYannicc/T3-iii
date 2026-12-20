import { describe, expect, it } from "@effect/vitest";

import * as Redacted from "effect/Redacted";

import {
  CODEX_AUTH_COMMAND_REFUSAL,
  codexLoadedUsageRoute,
  codexUsageRoute,
  codexUsageRouteEvidence,
  confirmedCodexUsageRoute,
  type CodexUsageRouteResult,
} from "./codexUsageRoute.ts";

// The shape codex-cli 0.178 `config/read` returns for a custom provider: every key, null if unset.
const provider = (overrides: Record<string, unknown> = {}) => ({
  name: "Gateway",
  base_url: "https://door.example/v1",
  model_catalog_url: null,
  usage_url: null,
  env_key: "GW_KEY",
  env_key_instructions: null,
  experimental_bearer_token: null,
  auth: null,
  gateway_oauth: null,
  aws: null,
  project_id: null,
  location: null,
  credential_file: null,
  wire_api: "responses",
  capabilities: null,
  query_params: null,
  http_headers: null,
  env_http_headers: null,
  request_max_retries: null,
  stream_max_retries: null,
  stream_idle_timeout_ms: null,
  websocket_connect_timeout_ms: null,
  requires_openai_auth: false,
  supports_websockets: false,
  supports_standalone_web_search: false,
  ...overrides,
});
const config = (overrides: Record<string, unknown> = {}, id = "gw") => ({
  model_provider: id,
  model_providers: { [id]: provider(overrides) },
});
const route = (overrides: Record<string, unknown> = {}): CodexUsageRouteResult =>
  codexUsageRoute(config(overrides));
const reason = (result: CodexUsageRouteResult) =>
  result._tag === "Refused" ? result.reason : undefined;

describe("codexUsageRoute", () => {
  it.each([
    ["https://door.example/v1", "https://door.example/v1/iii/limits"],
    ["https://door.example/v1/", "https://door.example/v1/iii/limits"],
    ["https://door.example/gw/v1", "https://door.example/gw/v1/iii/limits"],
    ["http://127.0.0.1:18555/v1", "http://127.0.0.1:18555/v1/iii/limits"],
  ])("reads %s as a gateway route", (baseUrl, limitsUrl) => {
    expect(route({ base_url: baseUrl })).toEqual({
      _tag: "Route",
      route: { providerId: "gw", baseUrl: limitsUrl.slice(0, -11), limitsUrl, envKey: "GW_KEY" },
    });
  });

  it.each([
    ["no /v1 path", "https://door.example/gw"],
    ["a host named v1", "https://v1"],
    ["plain HTTP off loopback", "http://door.example/v1"],
    ["credentials", "https://user:pass@door.example/v1"],
    ["a query", "https://door.example/v1?team=a"],
    ["a fragment", "https://door.example/v1#a"],
  ])("refuses a base_url with %s", (_label, baseUrl) => {
    expect(reason(route({ base_url: baseUrl }))).toContain("base_url");
  });

  it.each([
    ["the openai provider", { model_provider: "openai", model_providers: {} }],
    ["no provider", { model_providers: {} }],
    ["a dotted id", config({}, "g.w")],
    ["a missing provider record", { model_provider: "gw", model_providers: {} }],
    ["no config", undefined],
  ])("refuses %s", (_label, value) => {
    expect(codexUsageRoute(value)._tag).toBe("Refused");
  });

  it("refuses an env_key that is not a variable name", () => {
    for (const envKey of [null, "", "GW-KEY", "1KEY", "A B"]) {
      expect(reason(route({ env_key: envKey }))).toBe("The provider has no valid env_key.");
    }
  });

  it("names an auth command helper, with or without an env_key", () => {
    for (const overrides of [
      { auth: { command: "pools", args: ["token"] } },
      { auth: { command: "pools" }, env_key: null },
    ]) {
      expect(reason(route(overrides))).toBe(CODEX_AUTH_COMMAND_REFUSAL);
    }
  });

  it.each([
    ["experimental_bearer_token", "token"],
    ["gateway_oauth", {}],
    ["aws", { profile: "p" }],
    ["project_id", "p"],
    ["location", "us"],
    ["credential_file", "/creds.json"],
    ["query_params", { key: "v" }],
    ["env_http_headers", { Authorization: "OTHER_KEY" }],
    ["requires_openai_auth", true],
    ["http_headers", { Authorization: "Bearer other" }],
    ["http_headers", { "X-Signalbox-Priority": "low" }],
    ["http_headers", { "X-Signalbox-Priority": "normal", "X-Other": "1" }],
    ["model_catalog_url", "https://elsewhere.example/models"],
    ["usage_url", "https://elsewhere.example/usage"],
    ["capabilities", { remote_compaction: true, something_new: true }],
    ["a_future_field", "x"],
  ])("refuses %s %j", (key, value) => {
    expect(reason(route({ [key]: value }))).toBe(
      `The provider's ${key} can change the credential or where requests go.`,
    );
  });

  it("accepts tuning, both websocket settings and the priority opt-in", () => {
    for (const overrides of [
      { supports_websockets: true },
      { supports_websockets: false },
      { http_headers: { "x-signalbox-priority": " Normal " } },
      { http_headers: {}, query_params: {}, env_http_headers: {} },
      { request_max_retries: 2, stream_idle_timeout_ms: 1000, env_key_instructions: "Set it." },
      { capabilities: { remote_compaction: true, external_web_access: null } },
      { model_catalog_url: "https://door.example/v1/models", usage_url: "https://door.example/u" },
    ]) {
      expect(route(overrides)._tag, JSON.stringify(overrides)).toBe("Route");
    }
  });
});

describe("codexLoadedUsageRoute", () => {
  const loaded = (response: unknown, cwd: string | null = "/work") =>
    codexLoadedUsageRoute({ cwd, config: config(), response })._tag;

  it("trusts the config read only for the cwd and provider Codex loaded the thread with", () => {
    expect(loaded({ cwd: "/work", modelProvider: "gw" })).toBe("Route");
    expect(loaded({ cwd: "/elsewhere", modelProvider: "gw" })).toBe("Refused");
    expect(loaded({ cwd: "/work", modelProvider: "openai" })).toBe("Refused");
    expect(loaded({ cwd: "/work" })).toBe("Refused");
    expect(loaded({ cwd: "/work", modelProvider: "gw" }, null)).toBe("Refused");
  });
});

describe("confirmedCodexUsageRoute", () => {
  it("keeps a later route only when it is the earlier one", () => {
    const earlier = route();
    expect(confirmedCodexUsageRoute(earlier, route({ name: "renamed" }), "changed")).toEqual(
      route({ name: "renamed" }),
    );
    for (const later of [
      route({ base_url: "https://door.example/other/v1" }),
      route({ env_key: "OTHER_KEY" }),
      codexUsageRoute(undefined),
    ]) {
      expect(reason(confirmedCodexUsageRoute(earlier, later, "changed"))).toBe("changed");
    }
    expect(reason(confirmedCodexUsageRoute(codexUsageRoute(undefined), earlier, "unknown"))).toBe(
      "unknown",
    );
  });
});

describe("codexUsageRouteEvidence", () => {
  const route = codexUsageRoute({ model_provider: "gw", model_providers: { gw: provider() } });
  const own = [{ name: "GW_KEY", value: "own-key" }];

  it("keeps the instance's own key only when Codex reads that value", () => {
    const kept = codexUsageRouteEvidence(route, own, { GW_KEY: "own-key" });
    expect(kept.key && Redacted.value(kept.key)).toBe("own-key");
    // Inherited from the host, or overridden in the merged environment: not the instance's.
    expect(codexUsageRouteEvidence(route, [], { GW_KEY: "host-key" }).key).toBeUndefined();
    expect(codexUsageRouteEvidence(route, own, { GW_KEY: "other" }).key).toBeUndefined();
  });

  it("a probe that reported no route proves nothing", () => {
    const evidence = codexUsageRouteEvidence(undefined, own, { GW_KEY: "own-key" });
    expect(evidence.route._tag).toBe("Refused");
    expect(evidence.key).toBeUndefined();
  });
});
