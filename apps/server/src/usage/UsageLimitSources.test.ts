import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RpcClientId,
  SecretProviderId,
  SecretProviderKind,
  ServerConfigStreamEvent,
  UsageLimitSourceId,
  applyUsageLimitSourceCheckStamps,
  usageLimitSourceCheckStamps,
  type ProviderInstanceEnvironment,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type ServerSettings as ServerSettingsValue,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { collectHttpQuotaSources, collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import {
  CODEX_AUTH_COMMAND_REFUSAL,
  codexUsageRoute,
  CodexUsageRouteEvidence,
  refusedCodexUsageRoute,
  type CodexUsageRouteResult,
} from "../provider/codexUsageRoute.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexTurnRoutes from "./CodexTurnRoutes.ts";
import * as UsageLimitClientBindingLive from "./UsageLimitClientBindingLive.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

const layerEmptySecretResolver = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) => Effect.succeed(references.map(() => undefined)),
    invalidate: () => Effect.void,
  }),
);

const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);

const layerUsageTestEnv = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0],
  httpClient: HttpClient.HttpClient,
  secretResolver: Layer.Layer<SecretResolver.SecretResolver> = layerEmptySecretResolver,
) =>
  Layer.mergeAll(
    layerBackgroundPolicy,
    secretResolver,
    Layer.succeed(HttpClient.HttpClient, httpClient),
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(ServerSettings.layerTest(overrides)));

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("local-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("opaque-hub")]: {
              kind: "cliproxy",
              url: "file:///tmp/hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("named-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              label: "Named hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("valid-hub")]: {
              kind: "cliproxy",
              url: "https://hub.test:8317/team-a/management.html",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make(" ")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
          },
        },
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
    ),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    // The token may scope the dataset, so this source is never shared across environments.
    expect(snapshot?.endpoint).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
});

const countHttpQuotaReadsAfterProfileSwitch = (
  from: "performance" | "battery-saver",
  to: "performance" | "battery-saver",
) => {
  let requests = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: 1,
          accounts: [
            {
              id: "account",
              label: "External plan",
              windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 }],
            },
          ],
        }),
      );
    }),
  );
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* backgroundPolicy.reportClientActivity(
      AuthSessionId.make("session-1"),
      RpcClientId.make(1),
      {
        clientId: "test-client",
        clientKind: "web",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        scopes: [{ type: "provider-status" }],
        ttlMs: 120_000,
        observedAt: yield* DateTime.now,
      },
    );
    const updates = yield* Queue.unbounded<ServerSettingsValue>();
    const seen = yield* Queue.unbounded<void>();
    const select = (profile: "performance" | "battery-saver") =>
      settings.updateSettings({ backgroundActivity: { profile, schemaVersion: 1, overrides: {} } });
    yield* select(from);
    const sources = yield* UsageLimitSources.make.pipe(
      Effect.provideService(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          ...settings,
          subscribeChanges: Effect.succeed(
            Stream.fromQueue(updates).pipe(Stream.tap(() => Queue.offer(seen, undefined))),
          ),
        }),
      ),
    );
    yield* sources.streamChanges.pipe(
      Stream.filter((rows) => rows.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust("10 seconds");
    yield* Queue.offer(updates, yield* select(to));
    yield* Queue.take(seen);
    yield* TestClock.adjust("65 seconds");
    return requests;
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
};

it.effect.each([
  {
    name: "moves to the shorter interval when the profile speeds up",
    // Battery Saver (15 min) to Performance (1 min) at 10s: the next read lands by 75s.
    from: "battery-saver" as const,
    to: "performance" as const,
    expected: 2,
  },
  {
    name: "drops the old shorter timer when the profile slows down",
    // Performance to Battery Saver at 10s: the old one-minute timer must not read at 60s.
    from: "performance" as const,
    to: "battery-saver" as const,
    expected: 1,
  },
])("an HTTP quota refresh $name", ({ from, to, expected }) =>
  Effect.gen(function* () {
    expect(yield* countHttpQuotaReadsAfterProfileSwitch(from, to)).toBe(expected);
  }),
);

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string | undefined> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["Bearer resolved-key"]);
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("resolved-hub")]: {
              kind: "cliproxy",
              url: "https://resolved.test",
              managementKey: keySource("cliproxy#key"),
              enabled: true,
            },
            [UsageLimitSourceId.make("unresolved-hub")]: {
              kind: "cliproxy",
              url: "https://unresolved.test",
              managementKey: keySource("missing#key"),
              enabled: true,
            },
          },
        },
        HttpClient.make((request) =>
          Effect.sync(() => {
            authorizations.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
          }),
        ),
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Effect.succeed(
                references.map((reference) =>
                  reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
                ),
              ),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window does not block another model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt({
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: ProviderInstanceId.make("claudeAgent"),
          endpoint: "http://hub.test",
          model: null,
          cwd: undefined,
          turnKey: "session\u0000turn",
        }),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.succeed(
              UsageLimitSources.UsageLimitSources,
              UsageLimitSources.UsageLimitSources.of({
                current: Effect.sync(() => current),
                refresh: Effect.suspend(() => refresh),
                streamChanges: Stream.empty,
                consumeResetCredit: () => Effect.die("unused"),
              }),
            ),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "keeps checkedAt fresh for pooled multi-environment limits on unchanged polls while ignoring unrelated settings edits",
  () => {
    let usedPercent = 35;
    let pollCount = 0;
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              files: [
                {
                  id: "first.json",
                  auth_index: "a",
                  provider: "codex",
                  email: "first@example.com",
                  id_token: { chatgpt_account_id: "account-a" },
                },
              ],
            }),
          );
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            status_code: 200,
            body: JSON.stringify({
              plan_type: "pro",
              rate_limit: {
                secondary_window: {
                  used_percent: usedPercent,
                  reset_at: 4070908800,
                  limit_window_seconds: 604800,
                },
              },
            }),
          }),
        );
      }),
    );
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: "management-secret",
        enabled: true,
      },
    };
    const otherEnvironmentProvider = (checkedAt: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "first@example.com", label: "Pro" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
      },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const hubSettings = yield* settings.getSettings;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        // Wait for the startup refresh to settle before exercising subsequent refreshes and settings edits.
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(35);
        const initialCheckedAt = initial[0]!.checkedAt;
        const peerCheckedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000));
        const expectedRefreshedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 120_000));

        const hubEnv = EnvironmentId.make("env-hub");
        const peerEnv = EnvironmentId.make("env-peer");
        const pooledFor = (hubSources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
          collectLimitAccounts(
            new Map([
              [
                hubEnv,
                {
                  entry: { target: { label: "Hub" } },
                  serverConfig: { providers: [], usageLimitSources: hubSources },
                },
              ],
              [
                peerEnv,
                {
                  entry: { target: { label: "Peer" } },
                  serverConfig: { providers: [otherEnvironmentProvider(peerCheckedAt)] },
                },
              ],
            ]),
          );

        // Before the hub re-polls, the peer's newer reading wins.
        expect(pooledFor(initial)[0]?.limits.windows[0]?.usedPercent).toBe(60);

        // A successful hub poll with unchanged quota advances checkedAt so the hub wins again.
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const refreshed = yield* Queue.take(emissions);
        const refreshedCheckedAt = refreshed[0]!.checkedAt;
        expect(refreshedCheckedAt).toBe(expectedRefreshedAt);
        expect(refreshedCheckedAt > initialCheckedAt).toBe(true);
        expect((yield* sources.current)[0]?.checkedAt).toBe(refreshedCheckedAt);

        // Applying only the compact check-stamp delta keeps the pooled hub reading freshest.
        const stamps = usageLimitSourceCheckStamps(initial, refreshed);
        const clientSources = applyUsageLimitSourceCheckStamps(initial, stamps);
        expect(pooledFor(clientSources)[0]?.limits.checkedAt).toBe(expectedRefreshedAt);
        expect(pooledFor(clientSources)[0]?.limits.windows[0]?.usedPercent).toBe(35);

        // Unrelated settings edits with structurally identical usageLimitSources do not trigger a poll.
        const pollsBeforeSettingsEdit = pollCount;
        const toggled = yield* settings.updateSettings({
          defaultAutoPull: !hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...toggled,
          usageLimitSources: structuredClone(toggled.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        const restored = yield* settings.updateSettings({
          defaultAutoPull: hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...restored,
          usageLimitSources: structuredClone(restored.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(pollsBeforeSettingsEdit);

        // A real quota change publishes immediately as the very next stream item.
        usedPercent = 52;
        yield* TestClock.adjust("1 minute");
        yield* sources.refresh;
        const updated = yield* Queue.take(emissions);
        expect(updated[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(52);
      }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources }, client)));
    });
  },
);

it.effect(
  "subscribes to settings changes before the initial getSettings read so edits in flight are not missed",
  () => {
    const addedSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("late-hub")]: {
          kind: "cliproxy",
          url: "http://late-hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const changesPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
        const releaseInitialReads = yield* Deferred.make<void>();
        const allInitialReadsStarted = yield* Deferred.make<void>();
        let initialPhase = true;
        let waitingInitialReads = 0;
        let currentSettings: ServerSettingsValue = DEFAULT_SERVER_SETTINGS;

        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              getSettings: Effect.suspend(() => {
                // Hold startup getSettings reads (watcher, interval, initial refresh) while an edit lands.
                if (initialPhase) {
                  waitingInitialReads += 1;
                  const notify =
                    waitingInitialReads === 3
                      ? Deferred.succeed(allInitialReadsStarted, undefined)
                      : Effect.void;
                  return notify.pipe(
                    Effect.andThen(Deferred.await(releaseInitialReads)),
                    Effect.as(DEFAULT_SERVER_SETTINGS),
                  );
                }
                return Effect.sync(() => currentSettings);
              }),
              subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
          ),
        );
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );

        yield* Deferred.await(allInitialReadsStarted);
        // Publish the new source while the watcher's initial getSettings is still in flight.
        initialPhase = false;
        currentSettings = addedSettings;
        yield* PubSub.publish(changesPubSub, addedSettings);
        yield* Deferred.succeed(releaseInitialReads, undefined);

        const snapshots = yield* Queue.take(emissions);
        expect(snapshots.map((source) => source.id)).toEqual(["late-hub"]);
      }).pipe(Effect.provide(layerUsageTestEnv({}, client)));
    });
  },
);

it.effect(
  "re-polls secret-backed usage limit sources when secretProviders changes without polling on unrelated settings",
  () => {
    let secretReady = false;
    let pollCount = 0;
    const providerId = SecretProviderId.make("homelab");
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: { provider: providerId, reference: "hub-key" },
        enabled: true,
      },
    };
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        if (new URL(request.url).pathname.endsWith("/auth-files")) {
          pollCount += 1;
          return HttpClientResponse.fromWeb(request, Response.json({ files: [] }));
        }
        return HttpClientResponse.fromWeb(request, Response.json({ status_code: 200, body: "{}" }));
      }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.error).toBe(
          "Could not read the management key from its secret provider.",
        );
        expect(pollCount).toBe(0);

        const currentSettings = yield* settings.getSettings;
        const unrelated = yield* settings.updateSettings({
          defaultAutoPull: !currentSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...unrelated,
          usageLimitSources: structuredClone(unrelated.usageLimitSources),
          secretProviders: structuredClone(unrelated.secretProviders),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(0);

        secretReady = true;
        const withProvider = yield* settings.updateSettings({
          secretProviders: {
            [providerId]: {
              kind: SecretProviderKind.make("vault"),
              label: "Homelab",
              config: { url: "https://vault.test" },
            },
          },
        });
        yield* Queue.offer(settingsChanges, withProvider);
        yield* Queue.take(settingsPulled);
        const recovered = yield* Queue.take(emissions);
        expect(recovered[0]?.error).toBeUndefined();
        expect(pollCount).toBe(1);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            { usageLimitSources },
            client,
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                label: (provider) => Effect.succeed(provider),
                read: (references) =>
                  Effect.succeed(
                    references.map(() => (secretReady ? "resolved-secret" : undefined)),
                  ),
                invalidate: () => Effect.void,
              }),
            ),
          ),
        ),
      );
    });
  },
);

describe("iii limits sources", () => {
  // Times are relative to the test clock: moving it after the layers start would fire every
  // background timer scheduled in between.
  let t0 = 0;
  const DOOR = "https://door.example";
  const LIMITS = `${DOOR}/v1/iii/limits`;
  const instanceA = ProviderInstanceId.make("pool-a");
  const instanceB = ProviderInstanceId.make("pool-b");
  const instanceC = ProviderInstanceId.make("pool-codex");
  const secret = (reference: string) => ({
    provider: SecretProviderId.make("vault"),
    reference,
  });
  const doorAnswer = (resetInMinutes: number | null) => ({
    version: 1,
    observedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 - 5_000)),
    freshUntil: DateTime.formatIso(DateTime.makeUnsafe(t0 + 85_000)),
    complete: true,
    pool: { available: resetInMinutes === null, resetsAt: null },
    recovery: [
      resetInMinutes === null
        ? { modelIds: ["model-large"], state: "available", resetsAt: null }
        : {
            modelIds: ["model-large"],
            state: "exhausted",
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(t0 + resetInMinutes * 60_000)),
          },
    ],
    display: {
      windows: [
        {
          id: "five_hour",
          label: "5h",
          provider: "claude",
          kind: "session",
          constraint: "quota",
          usedPercent: 40,
          effectiveUsedPercent: resetInMinutes === null ? 40 : 100,
          weighting: "assumed_equal",
          observedAt: DateTime.formatIso(DateTime.makeUnsafe(t0 - 5_000)),
        },
      ],
    },
  });

  interface Door {
    readonly requests: Array<{
      url: string;
      authorization: string | undefined;
      headers: ReadonlyArray<string>;
    }>;
    respond: (key: string, url: string) => Response;
  }

  const makeDoor = (): Door => ({
    requests: [],
    respond: (key) => Response.json(doorAnswer(key === "key-b" ? 90 : 45)),
  });

  const layerIii = (
    door: Door,
    keys: Map<string, string>,
    overrides: Partial<ServerSettingsValue> = {},
  ) =>
    UsageLimitClientBindingLive.layer.pipe(
      // A Claude home in a temp dir keeps the proof off the machine's own settings files, and
      // Windows without ProgramFiles has no managed settings.
      Layer.provideMerge(
        Layer.mergeAll(
          // Only the Codex instance runs here; its probe evidence is whatever the test set.
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (id) =>
              Effect.succeed(
                id === instanceC
                  ? ({
                      instanceId: instanceC,
                      driverKind: ProviderDriverKind.make("codex"),
                      usageLimitRoute: Effect.sync(() => codexEvidence),
                    } as ProviderInstance)
                  : undefined,
              ),
            listInstances: Effect.succeed([]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
          Layer.succeed(HostProcess.Environment, hostEnvironment),
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.effect(
            HostProcess.HomeDirectory,
            Effect.flatMap(FileSystem.FileSystem, (fs) =>
              fs.makeTempDirectoryScoped({ prefix: "t3-iii-home-" }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(
        layerUsageTestEnv(
          {
            providerInstances: {
              [instanceA]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                environment: [
                  { name: "ANTHROPIC_BASE_URL", value: DOOR, sensitive: false },
                  { name: "ANTHROPIC_AUTH_TOKEN", value: secret("a"), sensitive: true },
                ],
              },
              [instanceB]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                environment: [
                  { name: "ANTHROPIC_BASE_URL", value: DOOR, sensitive: false },
                  { name: "ANTHROPIC_AUTH_TOKEN", value: secret("b"), sensitive: true },
                ],
              },
            },
            usageLimitSources: {
              [UsageLimitSourceId.make("iii-a")]: {
                kind: "http",
                url: LIMITS,
                managementKey: "",
                enabled: true,
                providerInstanceId: instanceA,
              },
              [UsageLimitSourceId.make("iii-b")]: {
                kind: "http",
                url: LIMITS,
                managementKey: "",
                enabled: true,
                providerInstanceId: instanceB,
              },
            },
            ...overrides,
          },
          HttpClient.make((request, url) =>
            Effect.sync(() => {
              const authorization = request.headers.authorization;
              door.requests.push({
                url: url.href,
                authorization,
                headers: Object.keys(request.headers).toSorted(),
              });
              return HttpClientResponse.fromWeb(
                request,
                door.respond(authorization?.replace(/^Bearer /, "") ?? "", url.href),
              );
            }),
          ),
          Layer.succeed(
            SecretResolver.SecretResolver,
            SecretResolver.SecretResolver.of({
              label: (provider) => Effect.succeed(provider),
              read: (references) =>
                Effect.suspend(() => secretGate).pipe(
                  Effect.as(references.map((reference) => keys.get(reference.reference))),
                ),
              invalidate: () => Effect.void,
            }),
          ),
        ),
      ),
    );

  // The session's workspace, a disposable directory whose project settings the binding reads.
  let project = "";
  // What the Codex instance's last probe proved, and the host environment its app-server inherits.
  let codexEvidence: unknown = undefined;
  const hostEnvironment: NodeJS.ProcessEnv = {};
  // Lets a test hold a read in the middle of proving its binding.
  let secretGate: Effect.Effect<void> = Effect.void;
  const recover = (
    instanceId: ProviderInstanceId,
    turnKey: string,
    options: { readonly cwd?: string | undefined } = {},
  ) =>
    Effect.gen(function* () {
      const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
      return yield* fallback.resetAt({
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId,
        endpoint: DOOR,
        model: "model-large",
        cwd: "cwd" in options ? options.cwd : project,
        turnKey,
      });
    });

  const startTurn = (
    instanceId: ProviderInstanceId,
    turnKey: string,
    options: { readonly cwd?: string | undefined; readonly session?: string } = {},
  ) =>
    Effect.gen(function* () {
      const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
      yield* fallback.noteTurnStarted({
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId,
        providerSessionId: options.session ?? `session:${instanceId}`,
        turnKey,
        cwd: Effect.succeed("cwd" in options ? options.cwd : project),
      });
    });

  const run = <A, E>(
    door: Door,
    keys: Map<string, string>,
    body: Effect.Effect<
      A,
      E,
      | UsageLimitSources.UsageLimitSources
      | BackgroundPolicy.BackgroundPolicy
      | ServerSettings.ServerSettingsService
      | FileSystem.FileSystem
    >,
    overrides?: Partial<ServerSettingsValue>,
    // Hub snapshots served beside the real sources, as a hub at the instance's endpoint would be.
    hubs: ReadonlyArray<UsageLimitSourceSnapshot> = [],
  ) =>
    Effect.gen(function* () {
      t0 = yield* Clock.currentTimeMillis;
      secretGate = Effect.void;
      codexEvidence = undefined;
      for (const name of Object.keys(hostEnvironment)) delete hostEnvironment[name];
      project = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-iii-project-",
      });
      const real = yield* UsageLimitSources.make;
      const sources = {
        ...real,
        current: Effect.map(real.current, (current) => [...current, ...hubs]),
      };
      return yield* body.pipe(
        Effect.provide(
          UsageLimitSources.layerResetFallback.pipe(
            Layer.provideMerge(Layer.succeed(UsageLimitSources.UsageLimitSources, sources)),
            Layer.provideMerge(CodexTurnRoutes.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(layerIii(door, keys, overrides)));

  it.effect("one door with two keys: each instance reads and recovers with its own key", () => {
    const door = makeDoor();
    const keys = new Map([
      ["a", "key-a"],
      ["b", "key-b"],
    ]);
    return run(
      door,
      keys,
      Effect.gen(function* () {
        const sources = yield* UsageLimitSources.UsageLimitSources;
        yield* sources.refresh;
        expect(new Set(door.requests.map((request) => request.url))).toEqual(new Set([LIMITS]));
        expect(door.requests.map((request) => request.authorization).toSorted()).toEqual([
          "Bearer key-a",
          "Bearer key-b",
        ]);
        const snapshots = yield* sources.current;
        expect(
          snapshots.map(({ id, endpoint, origin, error }) => ({ id, endpoint, origin, error })),
        ).toEqual([
          { id: "iii-a", endpoint: undefined, origin: undefined, error: undefined },
          { id: "iii-b", endpoint: undefined, origin: undefined, error: undefined },
        ]);
        expect(snapshots[0]?.quotaAccounts).toEqual([
          {
            id: "iii-claude",
            label: "Claude pool",
            providerInstanceId: "pool-a",
            windows: [
              {
                id: "five_hour:session",
                kind: "session",
                label: "Session (estimate)",
                usedPercent: 100,
              },
            ],
          },
        ]);
        // Neither key nor its fingerprint reaches clients.
        const wire = JSON.stringify(snapshots);
        expect(wire).not.toContain("key-a");
        expect(wire).not.toContain("key-b");
        yield* startTurn(instanceA, "a-turn");
        yield* startTurn(instanceB, "b-turn");
        expect(yield* recover(instanceA, "a-turn")).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(t0 + 45 * 60_000)),
        );
        expect(yield* recover(instanceB, "b-turn")).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(t0 + 90 * 60_000)),
        );
        // A turn the fallback never saw start has no proven binding.
        expect(yield* recover(instanceA, "unseen-turn")).toBeNull();
      }),
    );
  });

  it.effect("recovers after the re-read when the kept answer still showed room", () => {
    const door = makeDoor();
    let exhausted = false;
    door.respond = () => Response.json(doorAnswer(exhausted ? 45 : null));
    return run(
      door,
      new Map([
        ["a", "key-a"],
        ["b", "key-b"],
      ]),
      Effect.gen(function* () {
        const sources = yield* UsageLimitSources.UsageLimitSources;
        yield* sources.refresh;
        yield* startTurn(instanceA, "turn");
        exhausted = true;
        expect(yield* recover(instanceA, "turn")).toBe(
          DateTime.formatIso(DateTime.makeUnsafe(t0 + 45 * 60_000)),
        );
      }),
    );
  });

  it.effect(
    "a key rotated after the turn started, or refused after rotation, never recovers",
    () => {
      const door = makeDoor();
      const keys = new Map([
        ["a", "key-a"],
        ["b", "key-b"],
      ]);
      return run(
        door,
        keys,
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          yield* startTurn(instanceA, "old-turn");
          keys.set("a", "key-a2");
          expect(yield* recover(instanceA, "old-turn")).toBeNull();
          // The door refuses the new key; the refusal drops the old reading, so nothing recovers.
          door.respond = (key) =>
            key === "key-a2" ? new Response(null, { status: 401 }) : Response.json(doorAnswer(45));
          yield* sources.refresh;
          yield* startTurn(instanceA, "new-turn");
          expect(yield* recover(instanceA, "new-turn")).toBeNull();
          expect((yield* sources.current).find((source) => source.id === "iii-a")?.error).toBe(
            "The iii gateway refused the instance's key.",
          );
        }),
      );
    },
  );

  it.effect("waits out Retry-After and drops the answer it can no longer trust", () => {
    const door = makeDoor();
    return run(
      door,
      new Map([
        ["a", "key-a"],
        ["b", "key-b"],
      ]),
      Effect.gen(function* () {
        const sources = yield* UsageLimitSources.UsageLimitSources;
        yield* sources.refresh;
        door.respond = () => new Response(null, { status: 503, headers: { "retry-after": "120" } });
        yield* sources.refresh;
        const reads = door.requests.length;
        yield* startTurn(instanceA, "turn");
        expect(yield* recover(instanceA, "turn")).toBeNull();
        yield* sources.refresh;
        expect(door.requests.length).toBe(reads);
        yield* TestClock.adjust("121 seconds");
        yield* sources.refresh;
        expect(door.requests.length).toBe(reads + 2);
      }),
    );
  });

  it.effect("never sends a source token, an unbound source or a mismatched URL", () => {
    const door = makeDoor();
    return run(
      door,
      new Map([["a", "key-a"]]),
      Effect.gen(function* () {
        const sources = yield* UsageLimitSources.UsageLimitSources;
        yield* sources.refresh;
        expect(door.requests).toEqual([]);
        expect((yield* sources.current).map(({ id, error }) => ({ id, error }))).toEqual([
          {
            id: "with-token",
            error: "An iii limits source sends its instance's own key; remove its token.",
          },
          { id: "unbound", error: "Bind this iii limits source to a provider instance." },
          {
            id: "elsewhere",
            error: "The URL is not the limits URL of the bound instance's endpoint.",
          },
        ]);
      }),
      {
        usageLimitSources: {
          [UsageLimitSourceId.make("with-token")]: {
            kind: "http",
            url: LIMITS,
            managementKey: "operator-key",
            enabled: true,
            providerInstanceId: instanceA,
          },
          [UsageLimitSourceId.make("unbound")]: {
            kind: "http",
            url: LIMITS,
            managementKey: "",
            enabled: true,
          },
          [UsageLimitSourceId.make("elsewhere")]: {
            kind: "http",
            url: "https://other.example/v1/iii/limits",
            managementKey: "",
            enabled: true,
            providerInstanceId: instanceA,
          },
        },
      },
    );
  });

  describe("the session's workspace", () => {
    const keys = () =>
      new Map([
        ["a", "key-a"],
        ["b", "key-b"],
      ]);
    const reset = () => DateTime.formatIso(DateTime.makeUnsafe(t0 + 45 * 60_000));
    // A project setting that points the CLI at another path on the same gateway.
    const override = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${project}/.claude`, { recursive: true });
      yield* fs.writeFileString(
        `${project}/.claude/settings.local.json`,
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${DOOR}/project` } }),
      );
    });
    const removeOverride = Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(`${project}/.claude/settings.local.json`),
    );

    it.effect("an override added after the turn started blocks recovery", () =>
      run(
        makeDoor(),
        keys(),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          yield* startTurn(instanceA, "clean-start");
          yield* override;
          expect(yield* recover(instanceA, "clean-start")).toBeNull();
        }),
      ),
    );

    it.effect("a process first seen before its instance was bound stays refused", () => {
      const sourceId = UsageLimitSourceId.make("iii-a");
      return run(
        makeDoor(),
        keys(),
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const sources = yield* UsageLimitSources.UsageLimitSources;
          const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
          yield* startTurn(instanceA, "unbound-turn", { session: "early" });
          yield* settings.updateSettings({
            usageLimitSources: {
              [sourceId]: {
                kind: "http",
                url: LIMITS,
                managementKey: "",
                enabled: true,
                providerInstanceId: instanceA,
              },
            },
          });
          yield* sources.refresh;
          yield* startTurn(instanceA, "bound-turn", { session: "early" });
          expect(yield* recover(instanceA, "bound-turn")).toBeNull();
          yield* fallback.noteProcessLaunch(instanceA, "early");
          yield* startTurn(instanceA, "relaunched", { session: "early" });
          expect(yield* recover(instanceA, "relaunched")).toBe(reset());
        }),
        { usageLimitSources: {} },
      );
    });

    it.effect("a rotated key recovers again once the session's process relaunches", () => {
      const rotating = keys();
      return run(
        makeDoor(),
        rotating,
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
          yield* sources.refresh;
          yield* startTurn(instanceA, "before", { session: "kept" });
          rotating.set("a", "key-a2");
          yield* sources.refresh;
          yield* startTurn(instanceA, "stale-process", { session: "kept" });
          expect(yield* recover(instanceA, "stale-process")).toBeNull();
          yield* fallback.noteProcessLaunch(instanceA, "kept");
          yield* startTurn(instanceA, "after", { session: "kept" });
          expect(yield* recover(instanceA, "after")).toBe(reset());
        }),
      );
    });

    it.effect("an unknown workspace at start or at failure never recovers", () =>
      run(
        makeDoor(),
        keys(),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          yield* startTurn(instanceA, "no-start-cwd", { cwd: undefined, session: "first" });
          expect(yield* recover(instanceA, "no-start-cwd")).toBeNull();
          // A later turn of that process cannot vouch for what it read at first.
          yield* startTurn(instanceA, "known-later", { session: "first" });
          expect(yield* recover(instanceA, "known-later")).toBeNull();
          yield* startTurn(instanceA, "no-failure-cwd", { session: "second" });
          expect(yield* recover(instanceA, "no-failure-cwd", { cwd: undefined })).toBeNull();
        }),
      ),
    );

    it.effect("a process that began under an override stays refused until a new one launches", () =>
      run(
        makeDoor(),
        keys(),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          const fallback = yield* UsageLimitSources.UsageLimitResetFallback;
          yield* override;
          yield* startTurn(instanceA, "first-turn", { session: "long-lived" });
          yield* removeOverride;
          expect(yield* recover(instanceA, "first-turn")).toBeNull();
          yield* startTurn(instanceA, "later-turn", { session: "long-lived" });
          expect(yield* recover(instanceA, "later-turn")).toBeNull();
          // The same provider session spawns a new process, which reads the settings as they are.
          yield* fallback.noteProcessLaunch(instanceA, "long-lived");
          yield* startTurn(instanceA, "relaunched-turn", { session: "long-lived" });
          expect(yield* recover(instanceA, "relaunched-turn")).toBe(reset());
        }),
      ),
    );
  });

  const codex = ProviderDriverKind.make("codex");
  const SESSION = "codex-session";
  // Codex's `config/read` provider: the gateway's base path, the key's variable and the
  // priority opt-in, which the limits request must not send.
  const gatewayRoute = (provider: Record<string, unknown> = {}) =>
    codexUsageRoute({
      model_provider: "gw",
      model_providers: {
        gw: {
          name: "gw",
          base_url: `${DOOR}/v1/`,
          env_key: "GW_KEY",
          http_headers: { "X-Signalbox-Priority": "normal" },
          ...provider,
        },
      },
    });
  const prove = (key: string | null = "key-c", route = gatewayRoute()) => {
    codexEvidence = new CodexUsageRouteEvidence(
      route,
      key === null ? undefined : Redacted.make(key),
    );
  };
  // One gateway serving both pools; a Codex model ran out.
  const makeCodexDoor = (): Door => ({
    requests: [],
    respond: () => {
      const base = doorAnswer(45);
      return Response.json({
        ...base,
        recovery: [{ ...base.recovery[0], modelIds: ["gpt-5.5"] }],
        display: {
          windows: [
            ...base.display.windows,
            {
              ...base.display.windows[0],
              id: "primary",
              provider: "codex",
              effectiveUsedPercent: 100,
            },
          ],
        },
      });
    },
  });
  // The adapter's report for a turn, then the ingestor seeing it start.
  const codexTurn = (
    turnId: string,
    report: {
      readonly turnId?: string;
      readonly route?: CodexUsageRouteResult;
      readonly loadIsCurrent?: () => boolean;
    } | null = {},
  ) =>
    Effect.gen(function* () {
      if (report !== null) {
        yield* (yield* CodexTurnRoutes.CodexTurnRoutes).report({
          instanceId: instanceC,
          providerSessionId: SESSION,
          providerTurnId: report.turnId ?? turnId,
          route: report.route ?? gatewayRoute(),
          loadIsCurrent: Effect.sync(report.loadIsCurrent ?? (() => true)),
        });
      }
      yield* (yield* UsageLimitSources.UsageLimitResetFallback).noteTurnStarted({
        driver: codex,
        instanceId: instanceC,
        providerSessionId: SESSION,
        turnKey: UsageLimitSources.usageLimitTurnKey(SESSION, turnId),
        cwd: Effect.undefined,
      });
    });
  const recoverCodex = (turnId: string) =>
    Effect.flatMap(UsageLimitSources.UsageLimitResetFallback, (fallback) =>
      fallback.resetAt({
        driver: codex,
        instanceId: instanceC,
        endpoint: DOOR,
        model: "gpt-5.5",
        cwd: undefined,
        turnKey: UsageLimitSources.usageLimitTurnKey(SESSION, turnId),
      }),
    );

  describe("Codex instances", () => {
    const keys = () =>
      new Map([
        ["a", "key-a"],
        ["c", "key-c"],
      ]);
    const reset = () => DateTime.formatIso(DateTime.makeUnsafe(t0 + 45 * 60_000));
    const settings = (
      environment: ProviderInstanceEnvironment = [
        { name: "GW_KEY", value: secret("c"), sensitive: true },
      ],
    ): Partial<ServerSettingsValue> => ({
      providerInstances: {
        [instanceA]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: DOOR, sensitive: false },
            { name: "ANTHROPIC_AUTH_TOKEN", value: secret("a"), sensitive: true },
          ],
        },
        [instanceC]: { driver: codex, environment },
      },
      usageLimitSources: {
        [UsageLimitSourceId.make("iii-a")]: {
          kind: "http",
          url: LIMITS,
          managementKey: "",
          enabled: true,
          providerInstanceId: instanceA,
        },
        [UsageLimitSourceId.make("iii-c")]: {
          kind: "http",
          url: LIMITS,
          managementKey: "",
          enabled: true,
          providerInstanceId: instanceC,
        },
      },
    });
    it.effect("reads with the instance's own key and shows each pool once beside Claude", () => {
      const door = makeCodexDoor();
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          prove();
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect(door.requests.map((request) => request.url)).toEqual([LIMITS, LIMITS]);
          expect(door.requests.map((request) => request.authorization).toSorted()).toEqual([
            "Bearer key-a",
            "Bearer key-c",
          ]);
          // The priority opt-in labels model requests only; tracing headers aside, none goes along.
          for (const request of door.requests) {
            expect(
              request.headers.filter((name) => name !== "b3" && name !== "traceparent"),
            ).toEqual(["accept", "authorization"]);
          }
          const snapshots = yield* sources.current;
          expect(
            snapshots.map((snapshot) => ({
              id: snapshot.id,
              error: snapshot.error,
              pools: snapshot.quotaAccounts?.map(({ label, providerInstanceId }) => ({
                label,
                providerInstanceId,
              })),
            })),
          ).toEqual([
            {
              id: "iii-a",
              error: undefined,
              pools: [{ label: "Claude pool", providerInstanceId: instanceA }],
            },
            {
              id: "iii-c",
              error: undefined,
              pools: [{ label: "Codex pool", providerInstanceId: instanceC }],
            },
          ]);
          expect(JSON.stringify(snapshots)).not.toContain("key-c");
        }),
        settings(),
      );
    });

    it.effect.each([
      {
        name: "a key the instance only inherits from the host",
        environment: [],
        host: { GW_KEY: "key-c" },
        error: "GW_KEY is not one of the instance's own variables.",
      },
      {
        name: "a key the running instance was not built with",
        proven: "key-old",
        error: "The Codex instance has not picked up its current settings yet.",
      },
      {
        name: "a probe that proved no key",
        proven: null,
        error: "The Codex instance has not picked up its current settings yet.",
      },
      {
        name: "a probe that refused the route",
        route: refusedCodexUsageRoute("The provider's auth can change the credential."),
        error: "The provider's auth can change the credential.",
      },
      {
        name: "no probe at all",
        unprobed: true,
        error: "The Codex instance has not proven where it sends requests.",
      },
    ] as const)("refuses $name", (testCase) => {
      const door = makeCodexDoor();
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          Object.assign(hostEnvironment, "host" in testCase ? testCase.host : {});
          if (!("unprobed" in testCase)) {
            prove(
              "proven" in testCase ? testCase.proven : "key-c",
              "route" in testCase ? testCase.route : gatewayRoute(),
            );
          }
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect(door.requests.map((request) => request.authorization)).toEqual(["Bearer key-a"]);
          expect((yield* sources.current).find((source) => source.id === "iii-c")?.error).toBe(
            testCase.error,
          );
          yield* codexTurn("turn");
          expect(yield* recoverCodex("turn")).toBeNull();
        }),
        settings("environment" in testCase ? testCase.environment : undefined),
      );
    });

    it.effect("recovers only a turn whose own report holds on its current load", () => {
      const door = makeCodexDoor();
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          prove();
          yield* (yield* UsageLimitSources.UsageLimitSources).refresh;
          yield* codexTurn("proven");
          expect(yield* recoverCodex("proven")).toBe(reset());
          // The evidence is spent with the failure it answered.
          expect(yield* recoverCodex("proven")).toBeNull();

          // A report for another turn, even the latest one, cannot vouch for this turn.
          yield* codexTurn("unmatched", { turnId: "neighbour" });
          expect(yield* recoverCodex("unmatched")).toBeNull();
          yield* codexTurn("unreported", null);
          expect(yield* recoverCodex("unreported")).toBeNull();
          yield* codexTurn("refused", { route: refusedCodexUsageRoute("Changed since load.") });
          yield* codexTurn("other-route", { route: gatewayRoute({ env_key: "OTHER_KEY" }) });
          yield* codexTurn("stale-load", { loadIsCurrent: () => false });
          let loaded = true;
          yield* codexTurn("reloaded", { loadIsCurrent: () => loaded });
          // A reload, unload or app-server exit between start and failure.
          loaded = false;
          for (const turn of ["refused", "other-route", "stale-load", "reloaded"]) {
            expect(yield* recoverCodex(turn), turn).toBeNull();
          }
          // Never Claude's per-process proof: a Codex session serves many threads.
          yield* codexTurn("next");
          expect(yield* recoverCodex("next")).toBe(reset());
        }),
        settings(),
      );
    });

    it.effect("a rotated key never recovers a turn that started under the old one", () => {
      const door = makeCodexDoor();
      const rotating = keys();
      return run(
        door,
        rotating,
        Effect.gen(function* () {
          prove();
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          yield* codexTurn("before-rebuild");
          yield* codexTurn("before-rotation");
          rotating.set("c", "key-c2");
          // Settings changed but the instance still runs with the old key.
          expect(yield* recoverCodex("before-rebuild")).toBeNull();
          prove("key-c2");
          expect(yield* recoverCodex("before-rotation")).toBeNull();
          yield* codexTurn("after-rebuild");
          expect(yield* recoverCodex("after-rebuild")).toBe(reset());
          expect(door.requests.map((request) => request.authorization)).toContain("Bearer key-c2");
        }),
        settings(),
      );
    });
  });

  describe("instances that opt in with usageLimits", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const DOOR2 = "https://door2.example";
    const claudeEnvironment = (
      base = DOOR,
      extra: ProviderInstanceEnvironment = [],
    ): ProviderInstanceEnvironment => [
      { name: "ANTHROPIC_BASE_URL", value: base, sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: secret("a"), sensitive: true },
      ...extra,
    ];
    const claudeA = {
      driver: claude,
      displayName: "Work Claude",
      environment: claudeEnvironment(),
      usageLimits: "iii",
    } as const;
    const codexC = {
      driver: codex,
      displayName: "Work Codex",
      environment: [{ name: "GW_KEY", value: secret("c"), sensitive: true }],
      usageLimits: "iii",
    } as const;
    const only = (
      providerInstances: ServerSettingsValue["providerInstances"],
      usageLimitSources: ServerSettingsValue["usageLimitSources"] = {},
    ): Partial<ServerSettingsValue> => ({ providerInstances, usageLimitSources });
    const derivedA = UsageLimitSourceId.make(`instance:${instanceA}`);
    const derivedC = UsageLimitSourceId.make(`instance:${instanceC}`);
    const reset = () => DateTime.formatIso(DateTime.makeUnsafe(t0 + 45 * 60_000));
    // One gateway serving both pools, both models spent; the second door is a moved endpoint.
    const makeBothDoor = (): Door => ({
      requests: [],
      respond: (_key, url) => {
        const base = doorAnswer(45);
        const moved = url.startsWith(DOOR2);
        return Response.json({
          ...base,
          recovery: [base.recovery[0], { ...base.recovery[0], modelIds: ["gpt-5.5"] }],
          display: {
            windows: [
              { ...base.display.windows[0], effectiveUsedPercent: moved ? 10 : 100 },
              { ...base.display.windows[0], id: "primary", provider: "codex" },
            ],
          },
        });
      },
    });
    const shown = (snapshots: ReadonlyArray<UsageLimitSourceSnapshot>) =>
      snapshots.map(({ id, label, endpoint, origin, error, quotaAccounts }) => ({
        id,
        label,
        endpoint,
        origin,
        error,
        pools: quotaAccounts?.map((pool) => `${pool.label} @ ${pool.providerInstanceId}`),
      }));
    const claudeShown = {
      id: derivedA,
      label: "Work Claude",
      endpoint: undefined,
      origin: undefined,
      error: undefined,
      pools: [`Claude pool @ ${instanceA}`],
    };
    const codexShown = {
      ...claudeShown,
      id: derivedC,
      label: "Work Codex",
      pools: [`Codex pool @ ${instanceC}`],
    };

    it.effect.each([
      {
        name: "a Claude instance alone",
        instances: { [instanceA]: claudeA },
        keys: { a: "key-a" },
        expected: [claudeShown],
      },
      {
        name: "a Codex instance alone",
        instances: { [instanceC]: codexC },
        keys: { c: "key-c" },
        expected: [codexShown],
      },
      {
        name: "both together",
        instances: { [instanceA]: claudeA, [instanceC]: codexC },
        keys: { a: "key-a", c: "key-c" },
        expected: [claudeShown, codexShown],
      },
      {
        name: "both sharing one key",
        instances: { [instanceA]: claudeA, [instanceC]: codexC },
        keys: { a: "key-shared", c: "key-shared" },
        expected: [claudeShown, codexShown],
      },
    ])("$name: each shows and recovers its own pool once, with no second source", (testCase) => {
      const door = makeBothDoor();
      const keys = new Map(Object.entries(testCase.keys));
      return run(
        door,
        keys,
        Effect.gen(function* () {
          prove(testCase.keys.c ?? "key-c");
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect(door.requests.map((request) => request.url)).toEqual(
            testCase.expected.map(() => LIMITS),
          );
          expect(door.requests.map((request) => request.authorization).toSorted()).toEqual(
            Object.values(testCase.keys).map((key) => `Bearer ${key}`),
          );
          const snapshots = yield* sources.current;
          expect(shown(snapshots)).toEqual(testCase.expected);
          for (const key of Object.values(testCase.keys)) {
            expect(JSON.stringify(snapshots)).not.toContain(key);
          }
          // Clients show one section per instance and environment, never merged across them.
          const environment = (label: string) => ({
            entry: { target: { label } },
            serverConfig: { providers: [], usageLimitSources: snapshots },
          });
          const presentations = new Map([
            [EnvironmentId.make("env-a"), environment("Laptop")],
            [EnvironmentId.make("env-b"), environment("Desktop")],
          ]);
          expect(
            collectHttpQuotaSources(presentations).map(({ key, quotaAccounts }) => ({
              key,
              pools: quotaAccounts?.length,
            })),
          ).toEqual(
            ["env-a", "env-b"].flatMap((env) =>
              testCase.expected.map(({ id }) => ({ key: `${env}:${id}`, pools: 1 })),
            ),
          );
          expect(collectLimitAccounts(presentations)).toEqual([]);
          if (instanceA in testCase.instances) {
            yield* startTurn(instanceA, "a-turn");
            expect(yield* recover(instanceA, "a-turn")).toBe(reset());
          }
          if (instanceC in testCase.instances) {
            yield* codexTurn("c-turn");
            expect(yield* recoverCodex("c-turn")).toBe(reset());
          }
        }),
        only(testCase.instances),
      );
    });

    it.effect.each([
      { name: "an enabled", enabled: true },
      { name: "a disabled", enabled: false },
    ])("$name configured source bound to the instance replaces its derived one", ({ enabled }) => {
      const door = makeBothDoor();
      // Another hub on the same origin has the model spent; the marked instance must not use it.
      const otherHub = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: DOOR };
      return run(
        door,
        new Map([["a", "key-a"]]),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect((yield* sources.current).flatMap(({ id }) => (id === "hub" ? [] : [id]))).toEqual(
            enabled ? ["mine"] : [],
          );
          expect(door.requests).toHaveLength(enabled ? 1 : 0);
          expect((yield* sources.iiiReadings!(instanceA)).bound).toBe(true);
          expect(yield* recover(instanceA, "unproven-turn")).toBeNull();
        }),
        only(
          { [instanceA]: claudeA },
          {
            [UsageLimitSourceId.make("mine")]: {
              kind: "http",
              url: LIMITS,
              managementKey: "",
              enabled,
              providerInstanceId: instanceA,
            },
          },
        ),
        [otherHub],
      );
    });

    it.effect("an enabled non-iii source naming a marked instance keeps the hub's reset", () => {
      const door = makeBothDoor();
      const otherHub = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: DOOR };
      return run(
        door,
        new Map([["a", "key-a"]]),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          expect((yield* sources.iiiReadings!(instanceA)).bound).toBe(false);
          expect(yield* recover(instanceA, "hub-turn")).toBe(at(2));
        }),
        only(
          { [instanceA]: claudeA },
          {
            [UsageLimitSourceId.make("hand-edited")]: {
              kind: "cliproxy",
              url: `${DOOR}/hub`,
              managementKey: "synthetic-management-key",
              enabled: true,
              providerInstanceId: instanceA,
            },
          },
        ),
        [otherHub],
      );
    });

    it.effect("never reads an instance without the opt-in, priority header or not", () => {
      const door = makeBothDoor();
      return run(
        door,
        new Map([
          ["a", "key-a"],
          ["b", "key-b"],
          ["c", "key-c"],
        ]),
        Effect.gen(function* () {
          // The Codex route carries the priority header too.
          prove();
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect(yield* sources.current).toEqual([]);
          expect(door.requests).toEqual([]);
          for (const instance of [instanceA, instanceC]) {
            expect((yield* sources.iiiReadings!(instance)).bound).toBe(false);
          }
          // Turned off, it reads nothing, yet its marker still keeps hubs from speaking for it.
          expect((yield* sources.iiiReadings!(instanceB)).bound).toBe(true);
        }),
        only({
          [instanceA]: {
            driver: claude,
            environment: claudeEnvironment(DOOR, [
              {
                name: "ANTHROPIC_CUSTOM_HEADERS",
                value: "X-Signalbox-Priority: normal",
                sensitive: false,
              },
            ]),
          },
          [instanceB]: { ...claudeA, enabled: false },
          [instanceC]: { driver: codex, environment: codexC.environment },
        }),
      );
    });

    it.effect("refuses a Codex auth command helper without reading or using a hub", () => {
      const door = makeBothDoor();
      // A hub at the same endpoint has the model spent; refusing must not fall back to it.
      const spentHub = {
        ...hub([{ driver: "codex", windows: [spent("five_hour", 2)] }]),
        origin: DOOR,
      };
      return run(
        door,
        new Map([["c", "key-c"]]),
        Effect.scoped(
          Effect.gen(function* () {
            // The Pools CLI shape: the key comes from a command, with no env_key.
            const pools = codexUsageRoute({
              model_provider: "pools",
              model_providers: {
                pools: {
                  name: "pools",
                  base_url: `${DOOR}/v1`,
                  auth: { command: "/synthetic/pools-token" },
                },
              },
            });
            prove(null, pools);
            const sources = yield* UsageLimitSources.UsageLimitSources;
            yield* sources.refresh;
            expect(
              (yield* sources.current).flatMap(({ id, error }) =>
                id === derivedC ? [{ id, error }] : [],
              ),
            ).toEqual([{ id: derivedC, error: CODEX_AUTH_COMMAND_REFUSAL }]);
            yield* codexTurn("turn", { route: pools });
            expect(yield* recoverCodex("turn")).toBeNull();
            expect(door.requests).toEqual([]);
          }),
        ),
        only({ [instanceC]: codexC }),
        [spentHub],
      );
    });

    it.effect.each([
      {
        name: "a stale answer",
        respond: () =>
          Response.json({
            ...doorAnswer(45),
            freshUntil: DateTime.formatIso(DateTime.makeUnsafe(t0 - 1_000)),
          }),
        error: undefined,
        pools: [`Claude pool @ ${instanceA}`],
      },
    ])("$name shows on the derived source and never recovers", (testCase) => {
      const door = makeDoor();
      door.respond = testCase.respond;
      return run(
        door,
        new Map([["a", "key-a"]]),
        Effect.gen(function* () {
          const sources = yield* UsageLimitSources.UsageLimitSources;
          yield* sources.refresh;
          expect(shown(yield* sources.current)).toEqual([
            { ...claudeShown, error: testCase.error, pools: testCase.pools },
          ]);
          yield* startTurn(instanceA, "turn");
          expect(yield* recover(instanceA, "turn")).toBeNull();
        }),
        only({ [instanceA]: claudeA }),
      );
    });

    it.effect("adding, moving and removing the opt-in re-read without a refresh", () => {
      const door = makeBothDoor();
      return run(
        door,
        new Map([["a", "key-a"]]),
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const sources = yield* UsageLimitSources.UsageLimitSources;
          const published = (
            predicate: (current: ReadonlyArray<UsageLimitSourceSnapshot>) => boolean,
          ) => sources.streamChanges.pipe(Stream.filter(predicate), Stream.runHead);
          const claudePercent = (current: ReadonlyArray<UsageLimitSourceSnapshot>) =>
            current.find((source) => source.id === derivedA)?.quotaAccounts?.[0]?.windows[0]
              ?.usedPercent;
          const { usageLimits: _optIn, ...withoutOptIn } = claudeA;
          yield* sources.refresh;
          expect(yield* sources.current).toEqual([]);

          yield* settings.updateSettings({ providerInstances: { [instanceA]: claudeA } });
          yield* published((current) => claudePercent(current) === 100);
          yield* startTurn(instanceA, "before-move");

          const moved = { ...claudeA, environment: claudeEnvironment(DOOR2) };
          yield* settings.updateSettings({ providerInstances: { [instanceA]: moved } });
          yield* published((current) => claudePercent(current) === 10);
          expect(door.requests.at(-1)?.url).toBe(`${DOOR2}/v1/iii/limits`);
          // The turn started under the old endpoint, so the new answer cannot vouch for it.
          expect(yield* recover(instanceA, "before-move")).toBeNull();

          yield* startTurn(instanceA, "before-removal");
          yield* settings.updateSettings({
            providerInstances: { [instanceA]: { ...withoutOptIn, environment: moved.environment } },
          });
          yield* published((current) => current.length === 0);
          expect(yield* sources.iiiReadings!(instanceA)).toEqual({ bound: false, readings: [] });
          expect(yield* recover(instanceA, "before-removal")).toBeNull();
        }),
        only({ [instanceA]: { driver: claude, environment: claudeEnvironment() } }),
      );
    });
  });

  describe("a cold gateway", () => {
    const sourceId = UsageLimitSourceId.make("iii-a");
    const config = {
      kind: "http" as const,
      url: LIMITS,
      managementKey: "",
      enabled: true,
      providerInstanceId: instanceA,
    };
    // Battery Saver polls every 15 minutes, so only the retry reads inside these windows.
    const coldSettings = {
      backgroundActivity: {
        profile: "battery-saver" as const,
        schemaVersion: 1 as const,
        overrides: {},
      },
      usageLimitSources: { [sourceId]: config },
    };
    const busy = () => new Response(null, { status: 503, headers: { "retry-after": "35" } });
    const keys = () => new Map([["a", "key-a"]]);

    const start = (door: Door) =>
      Effect.gen(function* () {
        const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
        yield* backgroundPolicy.reportClientActivity(
          AuthSessionId.make("session-1"),
          RpcClientId.make(1),
          {
            clientId: "test-client",
            clientKind: "web",
            visible: true,
            focused: true,
            recentlyInteracted: true,
            scopes: [{ type: "provider-status" }],
            ttlMs: 3_600_000,
            observedAt: yield* DateTime.now,
          },
        );
        const sources = yield* UsageLimitSources.UsageLimitSources;
        yield* sources.refresh;
        // Lets the read the service starts with finish, wherever it lands.
        yield* TestClock.adjust("1 second");
        return { sources, reads: () => door.requests.length };
      });
    // The retry reads secrets and files for real, so wait for what it publishes.
    const published = (
      sources: UsageLimitSources.UsageLimitSources["Service"],
      predicate: (state: { error: string | undefined; bars: number }) => boolean,
    ) =>
      sources.streamChanges.pipe(
        Stream.map((current) => {
          const source = current.find((candidate) => candidate.id === sourceId);
          return { error: source?.error, bars: source?.quotaAccounts?.length ?? 0 };
        }),
        Stream.filter(predicate),
        Stream.runHead,
      );
    const sourceState = (sources: UsageLimitSources.UsageLimitSources["Service"]) =>
      Effect.map(sources.current, (current) => {
        const source = current.find((candidate) => candidate.id === sourceId);
        return { error: source?.error, bars: source?.quotaAccounts?.length ?? 0 };
      });

    it.effect("an expected 503 leaves no failed span; an unexpected status still does", () => {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const failed = () =>
        spans.flatMap((span) =>
          span.status._tag === "Ended" && Exit.isFailure(span.status.exit) ? [span.name] : [],
        );
      const door = makeDoor();
      door.respond = busy;
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          const { sources } = yield* start(door);
          yield* TestClock.adjust("35 seconds");
          yield* published(
            sources,
            (state) => state.error?.startsWith("Quota is unavailable") === true,
          );
          expect(failed()).toEqual([]);
          expect(spans.filter((span) => span.name === "IiiLimitsSource.request")).toHaveLength(2);
          door.respond = () => new Response(null, { status: 500 });
          yield* TestClock.adjust("40 seconds");
          yield* sources.refresh;
          expect(failed()).toEqual(["IiiLimitsSource.request"]);
        }),
        coldSettings,
      ).pipe(Effect.withTracer(tracer));
    });

    it.effect("retries once after Retry-After and then shows the pool", () => {
      const door = makeDoor();
      door.respond = busy;
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          const { sources, reads } = yield* start(door);
          expect(reads()).toBe(1);
          expect(yield* sourceState(sources)).toEqual({
            error: "Quota is not ready yet. T3 Code checks again in a moment.",
            bars: 0,
          });
          door.respond = () => Response.json(doorAnswer(45));
          yield* TestClock.adjust("32 seconds");
          expect(reads()).toBe(1);
          yield* TestClock.adjust("3 seconds");
          yield* published(sources, (state) => state.bars === 1);
          expect(reads()).toBe(2);
          expect(yield* sourceState(sources)).toEqual({ error: undefined, bars: 1 });
          yield* TestClock.adjust("10 minutes");
          expect(reads()).toBe(2);
        }),
        coldSettings,
      );
    });

    it.effect("ends the wait on a second 503 until a later normal read restores the pool", () => {
      const door = makeDoor();
      door.respond = busy;
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          const { sources, reads } = yield* start(door);
          yield* startTurn(instanceA, "turn");
          yield* TestClock.adjust("35 seconds");
          yield* published(
            sources,
            (state) => state.error?.startsWith("Quota is unavailable") === true,
          );
          expect(reads()).toBe(2);
          expect(yield* sourceState(sources)).toEqual({
            error:
              "Quota is unavailable for now. Refresh later or wait for the next automatic check.",
            bars: 0,
          });
          expect(yield* recover(instanceA, "turn")).toBeNull();
          // The retry's own Retry-After still holds, and nothing retries again.
          yield* sources.refresh;
          expect(reads()).toBe(2);
          yield* TestClock.adjust("5 minutes");
          expect(reads()).toBe(2);
          door.respond = () => Response.json(doorAnswer(45));
          yield* sources.refresh;
          expect(reads()).toBe(3);
          expect(yield* sourceState(sources)).toEqual({ error: undefined, bars: 1 });
        }),
        coldSettings,
      );
    });

    it.effect("a read that answers the wait first leaves the retry nothing to do", () => {
      const door = makeDoor();
      door.respond = busy;
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          const { sources, reads } = yield* start(door);
          door.respond = () => Response.json(doorAnswer(45));
          yield* TestClock.adjust("33 seconds");
          // A normal refresh is still proving its binding when the retry wakes behind it. Waiting
          // until it is inside the gate makes it hold the refresh lock before the clock moves.
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          secretGate = Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          );
          const held = yield* Effect.forkChild(sources.refresh);
          yield* Deferred.await(entered);
          yield* TestClock.adjust("2 seconds");
          // The woken retry waits behind the held read.
          expect(reads()).toBe(1);
          secretGate = Effect.void;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(held);
          yield* published(sources, (state) => state.bars === 1);
          yield* TestClock.adjust("1 minute");
          expect(reads()).toBe(2);
        }),
        coldSettings,
      );
    });

    it.effect("a rotated key reads at once instead of waiting out the old key's 503", () => {
      const door = makeDoor();
      door.respond = busy;
      const rotating = keys();
      return run(
        door,
        rotating,
        Effect.gen(function* () {
          const { sources, reads } = yield* start(door);
          expect(reads()).toBe(1);
          rotating.set("a", "key-a2");
          door.respond = () => Response.json(doorAnswer(45));
          yield* sources.refresh;
          expect(reads()).toBe(2);
          expect(door.requests.at(-1)?.authorization).toBe("Bearer key-a2");
          expect(yield* sourceState(sources)).toEqual({ error: undefined, bars: 1 });
        }),
        coldSettings,
      );
    });

    it.effect("an edited or removed source drops its pending retry and its wait", () => {
      const door = makeDoor();
      door.respond = busy;
      return run(
        door,
        keys(),
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const { sources, reads } = yield* start(door);
          door.respond = () => Response.json(doorAnswer(45));
          // The edit re-reads at once instead of waiting out the old configuration's Retry-After.
          yield* settings.updateSettings({
            usageLimitSources: { [sourceId]: { ...config, label: "Pool" } },
          });
          yield* sources.refresh;
          yield* TestClock.adjust("1 second");
          const afterEdit = reads();
          expect(afterEdit).toBeGreaterThan(1);
          expect(yield* sourceState(sources)).toEqual({ error: undefined, bars: 1 });
          // The first configuration's retry never fires.
          yield* TestClock.adjust("40 seconds");
          expect(reads()).toBe(afterEdit);
          door.respond = busy;
          yield* settings.updateSettings({
            usageLimitSources: { [sourceId]: { ...config, label: "Pool", enabled: false } },
          });
          yield* sources.refresh;
          yield* TestClock.adjust("40 seconds");
          expect(reads()).toBe(afterEdit);
        }),
        coldSettings,
      );
    });
  });
});
