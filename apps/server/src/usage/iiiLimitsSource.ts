import {
  resolveProviderInstanceEnabled,
  UsageLimitSourceId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerSettings,
  type UsageLimitSourceConfig,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  decodeIiiLimitsJson,
  iiiQuotaAccounts,
  iiiRecoveryResetAt,
  isIiiLimitsUrl,
  normalizeIiiLimitsUrl,
  retryAfterMs,
  type IiiReading,
} from "./iiiLimits.ts";
import { codexUsageRouteId } from "../provider/codexUsageRoute.ts";
import { CodexTurnRoutes } from "./CodexTurnRoutes.ts";
import * as ClientBinding from "./UsageLimitClientBinding.ts";

/** The last good iii answer of a source, kept on the server: it is bound to a credential. */
export interface IiiBoundReading extends IiiReading {
  readonly instanceId: ProviderInstanceId;
  readonly fingerprint: string;
}

/**
 * The iii source an instance's `usageLimits: "iii"` opts into. It has no URL of its own: it reads
 * the limits URL the instance's proven binding implies, so it never names an endpoint either.
 */
export interface DerivedIiiSourceConfig {
  readonly kind: "http";
  readonly derived: true;
  readonly label: string;
  readonly providerInstanceId: ProviderInstanceId;
}

export type SourceConfig = UsageLimitSourceConfig | DerivedIiiSourceConfig;

export const isDerivedIiiSource = (config: SourceConfig): config is DerivedIiiSourceConfig =>
  "derived" in config;

// Ids the settings UI writes are `<kind>-<host slug>`, which never holds a colon.
const derivedIiiSourceId = (instanceId: ProviderInstanceId) =>
  UsageLimitSourceId.make(`instance:${instanceId}`);

type SourceSettings = Pick<ServerSettings, "usageLimitSources" | "providerInstances">;

/**
 * The enabled sources to read: the configured ones, then one iii source per enabled instance that
 * opts in. Any configured source bound to that instance, enabled or not, replaces its derived one,
 * as does a configured source already using its id.
 */
export function usageLimitSourceEntries(
  settings: SourceSettings | null,
): ReadonlyArray<readonly [UsageLimitSourceId, SourceConfig]> {
  const configured = Object.entries(settings?.usageLimitSources ?? {});
  const derived = Object.entries(settings?.providerInstances ?? {}).flatMap(
    ([rawId, instance]): ReadonlyArray<readonly [UsageLimitSourceId, DerivedIiiSourceConfig]> => {
      const instanceId = rawId as ProviderInstanceId;
      const id = derivedIiiSourceId(instanceId);
      if (
        instance.usageLimits !== "iii" ||
        !resolveProviderInstanceEnabled(instance) ||
        Object.hasOwn(settings?.usageLimitSources ?? {}, id) ||
        configured.some(([, config]) => config.providerInstanceId === instanceId)
      ) {
        return [];
      }
      return [
        [
          id,
          {
            kind: "http",
            derived: true,
            label: instance.displayName ?? instanceId,
            providerInstanceId: instanceId,
          },
        ],
      ];
    },
  );
  return [
    ...configured.flatMap(([id, config]) =>
      config.enabled ? [[id as UsageLimitSourceId, config] as const] : [],
    ),
    ...derived,
  ];
}

export const isIiiSource = (config: SourceConfig) =>
  isDerivedIiiSource(config) || (config.kind === "http" && isIiiLimitsUrl(config.url));

export const iiiSourceConfigs = (settings: SourceSettings | null) =>
  usageLimitSourceEntries(settings).filter(([, config]) => isIiiSource(config));

const MAX_ANSWER_BYTES = 1024 * 1024;

// A wait the gateway asked for holds only for the configuration and key it was asked under.
export interface IiiBackoff {
  readonly until: number;
  readonly config: SourceConfig;
  readonly fingerprint: string;
}

const readAnswer = Effect.fn("IiiLimitsSource.readAnswer")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status !== 200) {
    return {
      _tag: "Status" as const,
      status: response.status,
      retryAfter: response.headers["retry-after"],
    };
  }
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > MAX_ANSWER_BYTES
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "iii limits answer exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return { _tag: "Answer" as const, answer: yield* decodeIiiLimitsJson(text) };
});

// The client marks every 4xx/5xx span failed, but a cold gateway answers 503 (or 429) by design.
// The limits request gets its own span instead: neutral for those, failed for anything else.
class IiiUnexpectedStatus extends Schema.TaggedError<IiiUnexpectedStatus>()("IiiUnexpectedStatus", {
  status: Schema.Number,
  retryAfter: Schema.optional(Schema.String),
}) {}

const classifyAnswer = Effect.fnUntraced(function* (
  answer: Effect.Success<ReturnType<typeof readAnswer>>,
) {
  if (answer._tag !== "Status") return answer;
  yield* Effect.annotateCurrentSpan("http.response.status_code", answer.status);
  if (answer.status !== 429 && answer.status !== 503) {
    return yield* new IiiUnexpectedStatus({
      status: answer.status,
      ...(answer.retryAfter === undefined ? {} : { retryAfter: answer.retryAfter }),
    });
  }
  return answer;
});

const NOT_READY = "Quota is not ready yet. T3 Code checks again in a moment.";
const UNAVAILABLE =
  "Quota is unavailable for now. Refresh later or wait for the next automatic check.";

/**
 * Reads `GET /v1/iii/limits` for sources bound to a provider instance. Only the instance's own key,
 * proven by its binding, is ever sent, and only to the URL its endpoint implies. Every refusal
 * drops the kept answer, so neither the display nor recovery can act on it.
 */
export const makeIiiLimitsSource = Effect.fn("IiiLimitsSource.make")(function* (deps: {
  readonly lastSnapshot: (id: string) => Effect.Effect<UsageLimitSourceSnapshot | undefined>;
  readonly sameConfig: (left: SourceConfig, right: SourceConfig) => boolean;
  /** Re-reads one source, serialized with refreshes, once its gateway said it would be ready. */
  readonly retry: (
    id: UsageLimitSourceId,
    config: SourceConfig,
    scheduledFor: IiiBackoff,
  ) => Effect.Effect<void>;
}) {
  const http = yield* HttpClient.HttpClient;
  const clientBinding = yield* ClientBinding.UsageLimitClientBinding;
  const scope = yield* Effect.scope;
  const readingsRef = yield* Ref.make<ReadonlyMap<string, IiiBoundReading>>(new Map());
  const backoffRef = yield* Ref.make<ReadonlyMap<string, IiiBackoff>>(new Map());
  const retries = new Map<string, Fiber.Fiber<void>>();

  const setReading = (id: string, reading: IiiBoundReading | undefined) =>
    Ref.update(readingsRef, (readings) => {
      const next = new Map(readings);
      if (reading) next.set(id, reading);
      else next.delete(id);
      return next;
    });
  const setBackoff = (id: string, wait?: IiiBackoff) =>
    Ref.update(backoffRef, (backoff) => {
      const next = new Map(backoff);
      if (wait === undefined) next.delete(id);
      else next.set(id, wait);
      return next;
    });
  const cancelRetry = Effect.fnUntraced(function* (id: string) {
    const pending = retries.get(id);
    retries.delete(id);
    if (pending) yield* Fiber.interrupt(pending);
  });

  const read = Effect.fn("IiiLimitsSource.read")(function* (
    id: UsageLimitSourceId,
    config: SourceConfig,
    base: Omit<UsageLimitSourceSnapshot, "accounts">,
    /** A retry names the wait it was scheduled for. */
    options?: { readonly retry?: IiiBackoff },
  ) {
    const fail = (error: string) =>
      setReading(id, undefined).pipe(Effect.as({ ...base, accounts: [], error }));
    const derived = isDerivedIiiSource(config);
    if (!derived && config.managementKey !== "") {
      return yield* fail("An iii limits source sends its instance's own key; remove its token.");
    }
    const instanceId = config.providerInstanceId;
    if (!instanceId) {
      return yield* fail("Bind this iii limits source to a provider instance.");
    }
    const binding = yield* clientBinding.resolve(instanceId);
    if (binding._tag === "Refused") return yield* fail(binding.reason);
    const { client } = binding;
    // A derived source has no URL to check: it reads where the instance's own binding points.
    if (!derived && normalizeIiiLimitsUrl(config.url) !== client.limitsUrl) {
      return yield* fail("The URL is not the limits URL of the bound instance's endpoint.");
    }
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const backoff = (yield* Ref.get(backoffRef)).get(id);
    // A read since then answered or replaced the wait, so this retry has nothing left to do.
    if (options?.retry !== undefined && backoff !== options.retry) {
      return (yield* deps.lastSnapshot(id)) ?? (yield* fail(NOT_READY));
    }
    if (
      backoff !== undefined &&
      (!deps.sameConfig(backoff.config, config) || backoff.fingerprint !== client.fingerprint)
    ) {
      yield* setBackoff(id);
      yield* cancelRetry(id);
    } else if (backoff !== undefined && options?.retry === undefined && now < backoff.until) {
      // Only a normal read waits here: a retry's timer can wake a moment before the deadline.
      return (yield* deps.lastSnapshot(id)) ?? (yield* fail(NOT_READY));
    }
    // This read supersedes a retry still waiting for the gateway.
    if (!options?.retry) yield* cancelRetry(id);
    const request = HttpClientRequest.get(client.limitsUrl).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader(
        client.header,
        client.header === "authorization"
          ? `Bearer ${Redacted.value(client.key)}`
          : Redacted.value(client.key),
      ),
    );
    const response = yield* http.execute(request).pipe(
      Effect.flatMap(readAnswer),
      Effect.flatMap(classifyAnswer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout("10 seconds"),
      Effect.withSpan("IiiLimitsSource.request"),
      Effect.catchTags({
        IiiUnexpectedStatus: ({ status, retryAfter }) =>
          Effect.succeed({ _tag: "Status" as const, status, retryAfter }),
      }),
      Effect.result,
    );
    if (response._tag === "Failure") return yield* fail("Could not read the iii limits source.");
    if (response.success._tag === "Status") {
      const { status, retryAfter } = response.success;
      if (status === 401 || status === 403) {
        yield* setBackoff(id);
        return yield* fail("The iii gateway refused the instance's key.");
      }
      if (status !== 429 && status !== 503) {
        return yield* fail("Could not read the iii limits source.");
      }
      const wait = retryAfterMs(retryAfter, now);
      const scheduledFor = { until: now + wait, config, fingerprint: client.fingerprint };
      yield* setBackoff(id, scheduledFor);
      // A cold gateway answers 503 until its first reading; one timed retry lets the first
      // screen fill in. A retry that is refused again ends the wait until the next normal read.
      if (status === 503 && !options?.retry) {
        const fiber = yield* Effect.sleep(wait).pipe(
          Effect.andThen(Effect.sync(() => retries.delete(id))),
          Effect.andThen(deps.retry(id, config, scheduledFor)),
          Effect.forkIn(scope),
        );
        retries.set(id, fiber);
        return yield* fail(NOT_READY);
      }
      return yield* fail(UNAVAILABLE);
    }
    yield* setBackoff(id);
    const { answer } = response.success;
    yield* setReading(id, { instanceId, fingerprint: client.fingerprint, answer, fetchedAt: now });
    return {
      ...base,
      accounts: [],
      quotaAccounts: iiiQuotaAccounts(answer, { instanceId, driver: client.driver }),
    } satisfies UsageLimitSourceSnapshot;
  });

  /** Drops what removed or disabled sources kept, including a retry still waiting. */
  const prune = Effect.fn("IiiLimitsSource.prune")(function* (settings: SourceSettings | null) {
    const live = new Set<string>(iiiSourceConfigs(settings).map(([id]) => id));
    yield* Ref.update(
      readingsRef,
      (readings) => new Map([...readings].filter(([id]) => live.has(id))),
    );
    yield* Ref.update(
      backoffRef,
      (backoff) => new Map([...backoff].filter(([id]) => live.has(id))),
    );
    for (const id of retries.keys()) {
      if (!live.has(id)) yield* cancelRetry(id);
    }
  });

  const readings = Effect.fnUntraced(function* (
    settings: SourceSettings | null,
    instanceId: ProviderInstanceId,
  ) {
    const ids = iiiSourceConfigs(settings).flatMap(([id, config]) =>
      config.providerInstanceId === instanceId ? [id] : [],
    );
    const kept = yield* Ref.get(readingsRef);
    // A marked instance takes no hub's reset, even with its own source turned off; an enabled
    // source of another kind that names it keeps that source's say.
    const marked = settings?.providerInstances?.[instanceId]?.usageLimits === "iii";
    const otherActive = Object.values(settings?.usageLimitSources ?? {}).some(
      (config) => config.enabled && config.providerInstanceId === instanceId,
    );
    return {
      bound: ids.length > 0 || (marked && !otherActive),
      readings: ids.flatMap((id) => {
        const reading = kept.get(id);
        return reading?.instanceId === instanceId ? [reading] : [];
      }),
    };
  });

  return { read, prune, readings };
});

export interface IiiTurnStart {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly turnKey: string;
  /** Where the session runs; read only for instances that use iii recovery. */
  readonly cwd: Effect.Effect<string | undefined>;
}

export interface IiiRecoveryInput {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  /** Origin the instance's live snapshot sends requests to. */
  readonly endpoint: string;
  readonly model: string | null;
  /** Where the failed turn ran; its project settings can replace the credential. */
  readonly cwd: string | undefined;
  readonly turnKey: string;
}

const MAX_TRACKED_TURNS = 256;
const MAX_TRACKED_SESSIONS = 4096;

const setCapped = <V>(map: Map<string, V>, key: string, value: V, cap: number) => {
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= cap) break;
    map.delete(oldest);
  }
};

/**
 * Recovery for instances bound to an iii source. A turn's binding is recorded when it starts and
 * must still hold, unchanged, when it fails; the answer used must have been read with that key.
 */
export const makeIiiRecovery = Effect.fn("IiiRecovery.make")(function* (sources: {
  readonly refresh: Effect.Effect<void>;
  readonly iiiReadings: (instanceId: ProviderInstanceId) => Effect.Effect<{
    readonly bound: boolean;
    readonly readings: ReadonlyArray<IiiBoundReading>;
  }>;
}) {
  const binding = yield* ClientBinding.UsageLimitClientBinding;
  const codexRoutes = yield* CodexTurnRoutes;
  // The fingerprint each tracked turn started under; null when no binding could be proven.
  const turns = new Map<string, string | null>();
  // Claude reads its settings when its process spawns, so each process keeps the proof of its
  // first turn: one that started under an override stays refused even after the override is gone.
  // A provider session outlives its processes, so a launch clears the entry.
  const sessions = new Map<string, string | null>();
  const sessionKey = (instanceId: ProviderInstanceId, providerSessionId: string) =>
    `${instanceId}\u0000${providerSessionId}`;

  const boundClient = (instanceId: ProviderInstanceId, cwd?: string) =>
    binding
      .resolve(instanceId, { cwd })
      .pipe(Effect.map((bound) => (bound._tag === "Bound" ? bound.client : null)));

  // A binding proven for the session's own workspace, whose project settings the CLI reads too.
  // A fingerprint, null for a refusal, or undefined when the workspace or proof is unknown.
  const workspaceFingerprint = (instanceId: ProviderInstanceId, cwd: string | undefined) =>
    cwd === undefined
      ? Effect.undefined
      : boundClient(instanceId, cwd).pipe(
          Effect.map((client): string | null | undefined => client?.fingerprint ?? null),
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => undefined),
        );

  // Codex pins its route when a native thread loads, and one provider session serves many
  // threads, so the turn's own report stands in for Claude's per-process memory. The report must
  // name this exact turn, its load must still be current, and its route must be the binding's,
  // which with the same key gives the binding's fingerprint.
  const codexTurnClient = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    turnKey: string,
  ) {
    const report = yield* codexRoutes.get(turnKey);
    if (
      report === undefined ||
      report.instanceId !== instanceId ||
      report.route._tag !== "Route" ||
      !(yield* report.loadIsCurrent)
    ) {
      return null;
    }
    const client = yield* boundClient(instanceId).pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => null),
    );
    return client?.driver === "codex" && client.routeId === codexUsageRouteId(report.route.route)
      ? client
      : null;
  });

  const noteProcessLaunch = (instanceId: ProviderInstanceId, providerSessionId: string) =>
    Effect.sync(() => void sessions.delete(sessionKey(instanceId, providerSessionId)));

  // Runs for every running-turn update, so it stays untraced and returns early.
  const noteTurnStarted = Effect.fnUntraced(function* (start: IiiTurnStart) {
    if (turns.has(start.turnKey)) return;
    if (start.driver === "codex") {
      if (!(yield* sources.iiiReadings(start.instanceId)).bound) return;
      const client = yield* codexTurnClient(start.instanceId, start.turnKey);
      setCapped(turns, start.turnKey, client?.fingerprint ?? null, MAX_TRACKED_TURNS);
      return;
    }
    const key = sessionKey(start.instanceId, start.providerSessionId);
    if (!(yield* sources.iiiReadings(start.instanceId)).bound) {
      // A process first seen unbound was never proven, so binding the instance later cannot vouch for it.
      if (!sessions.has(key)) setCapped(sessions, key, null, MAX_TRACKED_SESSIONS);
      return;
    }
    // Read now, not later in a fork, so a key changed after the turn began cannot pass as its own.
    const cwd = yield* start.cwd.pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
    const fingerprint = yield* workspaceFingerprint(start.instanceId, cwd);
    // An unknown first answer refuses the process too: a later turn cannot vouch for settings the
    // process may have read under an override. Its next launch tries again.
    if (!sessions.has(key)) setCapped(sessions, key, fingerprint ?? null, MAX_TRACKED_SESSIONS);
    const sessionFingerprint = sessions.get(key);
    setCapped(
      turns,
      start.turnKey,
      fingerprint !== undefined && fingerprint !== null && sessionFingerprint === fingerprint
        ? fingerprint
        : null,
      MAX_TRACKED_TURNS,
    );
  });

  const takeTurn = (turnKey: string) =>
    Effect.sync(() => {
      const fingerprint = turns.get(turnKey);
      turns.delete(turnKey);
      return fingerprint;
    });

  const resetAt = Effect.fn("IiiRecovery.resetAt")(
    function* (input: IiiRecoveryInput, startedWith: string | null | undefined) {
      if (startedWith === undefined || startedWith === null) return null;
      const client =
        input.driver === "codex"
          ? yield* codexTurnClient(input.instanceId, input.turnKey)
          : // Without the session's workspace its project settings are unknown, so nothing is proven.
            input.cwd === undefined
            ? null
            : // Recovery runs inline while a failed turn is ingested, so a slow secret read gives up.
              yield* boundClient(input.instanceId, input.cwd).pipe(
                Effect.timeout("2 seconds"),
                Effect.orElseSucceed(() => null),
              );
      if (
        client === null ||
        client.driver !== input.driver ||
        client.fingerprint !== startedWith ||
        URL.parse(client.limitsUrl)?.origin !== input.endpoint
      ) {
        return null;
      }
      // The pool usually ran out after the last read, so the kept answer still shows room.
      yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
      const readings = (yield* sources.iiiReadings(input.instanceId)).readings.filter(
        (reading) => reading.fingerprint === client.fingerprint,
      );
      if (readings.length !== 1) return null;
      return iiiRecoveryResetAt(
        readings[0]!,
        input.model,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    },
    (effect, input) => Effect.ensuring(effect, codexRoutes.forget(input.turnKey)),
  );

  const forgetTurn = (turnKey: string) =>
    Effect.asVoid(takeTurn(turnKey)).pipe(Effect.andThen(codexRoutes.forget(turnKey)));

  return { noteTurnStarted, noteProcessLaunch, takeTurn, forgetTurn, resetAt };
});
