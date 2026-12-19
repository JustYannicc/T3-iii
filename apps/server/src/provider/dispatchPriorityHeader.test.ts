import { assert, describe, it } from "@effect/vitest";

import {
  claudeCustomHeadersWithPriority,
  claudeDispatchHeaderTemplate,
  codexDispatchHeaderConfig,
} from "./dispatchPriorityHeader.ts";

describe("claude dispatch header", () => {
  const configured = "X-Other: keep\nX-Signalbox-Priority: normal";

  it("relabels only an instance that sends normal to its own custom endpoint", () => {
    const environment = {
      ANTHROPIC_BASE_URL: "https://127.0.0.1:1",
      ANTHROPIC_CUSTOM_HEADERS: configured,
    };
    const both = new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"]);
    assert.strictEqual(
      claudeDispatchHeaderTemplate({ instanceVariableNames: both, environment }),
      configured,
    );
    // Inherited from the host rather than set on the instance.
    assert.isUndefined(
      claudeDispatchHeaderTemplate({
        instanceVariableNames: new Set(["ANTHROPIC_CUSTOM_HEADERS"]),
        environment,
      }),
    );
    assert.isUndefined(
      claudeDispatchHeaderTemplate({
        instanceVariableNames: both,
        environment: { ...environment, ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      }),
    );
    for (const value of ["low", "high", ""]) {
      assert.isUndefined(
        claudeDispatchHeaderTemplate({
          instanceVariableNames: both,
          environment: {
            ...environment,
            ANTHROPIC_CUSTOM_HEADERS: `X-Signalbox-Priority: ${value}`,
          },
        }),
        value,
      );
    }
  });

  it("replaces the one priority line and keeps the others", () => {
    assert.strictEqual(
      claudeCustomHeadersWithPriority(configured, "high"),
      "X-Other: keep\nX-Signalbox-Priority: high",
    );
    assert.isUndefined(
      claudeCustomHeadersWithPriority(`${configured}\nx-signalbox-priority: normal`, "high"),
    );
  });
});

describe("codexDispatchHeaderConfig", () => {
  const config = (provider: Record<string, unknown>, modelProvider = "gw") => ({
    model_provider: modelProvider,
    model_providers: {
      gw: { base_url: "https://127.0.0.1:1/v1", ...provider },
      other: {
        base_url: "https://127.0.0.1:2/v1",
        http_headers: { "X-Signalbox-Priority": "normal" },
      },
    },
  });

  it("relabels only the selected custom provider when it sends normal", () => {
    assert.deepStrictEqual(
      codexDispatchHeaderConfig(
        config({ http_headers: { "X-Other": "keep", "X-Signalbox-Priority": "normal" } }),
        "high",
      ),
      { "model_providers.gw.http_headers.X-Signalbox-Priority": "high" },
    );
    const notOptedIn = [
      config({ http_headers: { "X-Signalbox-Priority": "low" } }),
      config({ http_headers: { "X-Other": "keep" } }),
      config({
        http_headers: { "X-Signalbox-Priority": "normal" },
        env_http_headers: { "X-Signalbox-Priority": "PRIORITY_VAR" },
      }),
      { model_providers: config({}).model_providers },
      { model_provider: "openai", model_providers: {} },
    ];
    for (const candidate of notOptedIn) {
      assert.isUndefined(codexDispatchHeaderConfig(candidate, "high"), JSON.stringify(candidate));
    }
  });
});
