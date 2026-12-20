import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  iiiLimitsUrlFor,
  iiiQuotaAccounts,
  iiiRecoveryResetAt,
  retryAfterMs,
  type IiiLimitsAnswer,
} from "./iiiLimits.ts";

const NOW = Date.parse("2031-03-04T10:00:00.000Z");
const minutes = (count: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + count * 60_000));

const answer = (overrides: Partial<IiiLimitsAnswer> = {}): IiiLimitsAnswer => ({
  version: 1,
  observedAt: minutes(-0.5),
  freshUntil: minutes(1),
  complete: true,
  recovery: [
    { modelIds: ["model-large"], state: "exhausted", resetsAt: minutes(45) },
    { modelIds: ["model-small"], state: "available", resetsAt: null },
  ],
  display: { windows: [] },
  ...overrides,
});

describe("iiiRecoveryResetAt", () => {
  const reading = (value: IiiLimitsAnswer, fetchedAt = NOW - 30_000) => ({
    answer: value,
    fetchedAt,
  });

  it.each([
    { name: "an exhausted model with a future reset", value: answer(), expected: minutes(45) },
    {
      name: "the 1M-context alias of a listed model",
      model: "model-large[1m]",
      value: answer(),
      expected: minutes(45),
    },
    { name: "an alias the answer does not list", model: "large", value: answer() },
    { name: "a model with room in a split pool", model: "model-small", value: answer() },
    { name: "an incomplete reading", value: answer({ complete: false }) },
    { name: "a reading past freshUntil", value: answer({ freshUntil: minutes(-0.1) }) },
    {
      name: "a reading kept past the client's own bound",
      value: answer({ freshUntil: minutes(60) }),
      fetchedAt: NOW - 91_000,
    },
    { name: "a reading observed in the future", value: answer({ observedAt: minutes(1) }) },
    {
      name: "an exhausted model with no clock",
      value: answer({
        recovery: [{ modelIds: ["model-large"], state: "exhausted", resetsAt: null }],
      }),
    },
    {
      name: "a reset already past",
      value: answer({
        recovery: [{ modelIds: ["model-large"], state: "exhausted", resetsAt: minutes(-1) }],
      }),
    },
    {
      name: "a model listed twice",
      value: answer({
        recovery: [
          { modelIds: ["model-large"], state: "exhausted", resetsAt: minutes(45) },
          { modelIds: ["model-large"], state: "exhausted", resetsAt: minutes(90) },
        ],
      }),
    },
    {
      name: "an unknown or unavailable state",
      value: answer({
        recovery: [{ modelIds: ["model-large"], state: "unknown", resetsAt: minutes(45) }],
      }),
    },
  ])("$name", ({ value, model = "model-large", fetchedAt, expected = null }) => {
    expect(iiiRecoveryResetAt(reading(value, fetchedAt), model, NOW)).toBe(expected);
  });
});

describe("iiiQuotaAccounts", () => {
  const bound = {
    instanceId: ProviderInstanceId.make("pool-claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
  };
  const window = (overrides: Record<string, unknown>) => ({
    id: "five_hour",
    provider: "claude",
    kind: "session" as const,
    effectiveUsedPercent: 40,
    weighting: "assumed_equal",
    effectiveResetsAt: minutes(120),
    ...overrides,
  });

  it("shows effective figures as labelled estimates and keeps unlike periods apart", () => {
    const accounts = iiiQuotaAccounts(
      answer({
        display: {
          windows: [
            // A spent weekly window already made the effective session 100 %.
            window({ effectiveUsedPercent: 100, effectiveResetsAt: minutes(300) }),
            window({ id: "seven_day", kind: "weekly", effectiveUsedPercent: 100 }),
            window({
              id: "seven_day_large",
              kind: "weekly",
              modelIds: ["model-large"],
              effectiveUsedPercent: 70,
              effectiveResetsAt: undefined,
            }),
            // The same scope twice is ambiguous, so neither shows.
            window({ id: "seven_day", kind: "weekly", effectiveUsedPercent: null }),
            window({ id: "iii_7d_oi", kind: "other", effectiveUsedPercent: 5 }),
            // Generic ids may repeat; unknown ones never show and never hide a known window.
            window({ id: "iii_other", kind: "other", effectiveUsedPercent: 5 }),
            window({ id: "iii_other", kind: "other", effectiveUsedPercent: 90 }),
            window({ id: "iii_other", kind: "session", effectiveUsedPercent: 90 }),
            window({ id: "iii_other", kind: "session", effectiveUsedPercent: 90 }),
            window({ id: "five_hour", kind: "weekly" }),
            window({ provider: "codex", id: "primary", kind: "session", effectiveUsedPercent: 30 }),
            window({
              provider: "codex",
              id: "secondary",
              kind: "monthly",
              effectiveUsedPercent: 100,
            }),
            window({
              provider: "codex",
              id: "secondary",
              kind: "weekly",
              effectiveUsedPercent: 20,
            }),
            window({ provider: "xai", id: "five_hour" }),
            window({ id: "seven_day_small", kind: "weekly", weighting: "something_new" }),
          ],
        },
      }),
      bound,
    );
    expect(accounts).toEqual([
      {
        id: "iii-claude",
        label: "Claude pool",
        providerInstanceId: "pool-claude",
        windows: [
          {
            id: "five_hour:session",
            kind: "session",
            label: "Session (estimate)",
            usedPercent: 100,
            resetsAt: minutes(300),
          },
          {
            id: "seven_day_large:weekly:model-large",
            kind: "weekly",
            label: "Weekly · model-large (estimate)",
            usedPercent: 70,
          },
        ],
      },
    ]);
  });

  it("shows only the bound driver's pool, so two sources on one gateway never repeat one", () => {
    const both = answer({
      display: {
        windows: [
          window({}),
          window({ provider: "codex", id: "primary", kind: "session", effectiveUsedPercent: 30 }),
        ],
      },
    });
    const codex = {
      instanceId: ProviderInstanceId.make("pool-codex"),
      driver: ProviderDriverKind.make("codex"),
    };
    expect(iiiQuotaAccounts(both, bound).map(({ label }) => label)).toEqual(["Claude pool"]);
    expect(iiiQuotaAccounts(both, codex)).toEqual([
      {
        id: "iii-codex",
        label: "Codex pool",
        providerInstanceId: "pool-codex",
        windows: [
          {
            id: "primary:session",
            kind: "session",
            label: "Session (estimate)",
            usedPercent: 30,
            resetsAt: minutes(120),
          },
        ],
      },
    ]);
  });

  it("shows a measured figure without the estimate label", () => {
    const [account] = iiiQuotaAccounts(
      answer({ display: { windows: [window({ weighting: "measured" })] } }),
      bound,
    );
    expect(account?.windows).toEqual([
      {
        id: "five_hour:session",
        kind: "session",
        label: "Session",
        usedPercent: 40,
        resetsAt: minutes(120),
      },
    ]);
  });
});

describe("iiiLimitsUrlFor", () => {
  it.each([
    ["https://door.example/", "https://door.example/v1/iii/limits"],
    ["https://door.example/gateway/", "https://door.example/gateway/v1/iii/limits"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080/v1/iii/limits"],
    ["http://door.example", undefined],
    ["https://user:secret@door.example", undefined],
    ["https://door.example/?team=a", undefined],
    ["https://door.example/#a", undefined],
  ])("%s", (base, expected) => {
    expect(iiiLimitsUrlFor(base)).toBe(expected);
  });
});

it("retryAfterMs honours seconds and dates and caps long waits", () => {
  expect(retryAfterMs("30", NOW)).toBe(30_000);
  expect(retryAfterMs("Tue, 04 Mar 2031 10:02:00 GMT", NOW)).toBe(120_000);
  expect(retryAfterMs(undefined, NOW)).toBe(60_000);
  expect(retryAfterMs("86400", NOW)).toBe(15 * 60_000);
});
