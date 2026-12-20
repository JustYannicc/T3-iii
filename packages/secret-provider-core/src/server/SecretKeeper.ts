// Keeps keys through the one configured provider that can; a key is usable only once its consumer
// holds it, for the use the consumer reports. State lives at the provider by the card's request
// key, so restarts and lost replies recover there. Callers pass back the `keeper` an `ask` named,
// so a provider changed mid-card never receives that card's answer.
import type { ServerSettings } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SecretProviderDriver, SecretProviderDriverServices } from "./driver.ts";
import {
  type KeptSecret,
  type KeptUse,
  SecretKeepError,
  type SecretKeepPurpose,
} from "./keeping.ts";

const MAX_FIND_RESULTS = 20;
const BINDING_POLL_INTERVAL = Duration.seconds(1);

export class SecretKeeper extends Context.Service<
  SecretKeeper,
  {
    /**
     * `reused` only for an exact match whose consumer holds the key. Otherwise the card asks, and
     * every later call for it passes the `keeper` named here.
     */
    readonly ask: (input: {
      readonly requestKey: string;
      readonly purpose: SecretKeepPurpose;
      readonly name?: string;
      /** A retry of a card passes the keeper it was opened with. */
      readonly keeper?: string;
    }) => Effect.Effect<
      { readonly reused: KeptUse } | { readonly ask: true; readonly keeper: string },
      SecretKeepError
    >;
    /** Keeps a value the person typed; succeeds only once the consumer holds it. */
    readonly keep: (input: {
      readonly keeper: string;
      readonly requestKey: string;
      readonly name: string;
      readonly value: string;
      readonly wait: Duration.Input;
    }) => Effect.Effect<KeptUse, SecretKeepError>;
    /** Names for the person's query, for the card only. */
    readonly find: (input: {
      readonly keeper: string;
      readonly requestKey: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<string>, SecretKeepError>;
    /** Lends a key the person picked from `find`; succeeds only once the consumer holds it. */
    readonly pick: (input: {
      readonly keeper: string;
      readonly requestKey: string;
      readonly name: string;
      readonly wait: Duration.Input;
    }) => Effect.Effect<KeptUse, SecretKeepError>;
    /**
     * Ends a card's request at its provider. Never fails: a request its provider no longer has, or
     * one left unclosed, expires there.
     */
    readonly close: (input: {
      readonly keeper: string;
      readonly requestKey: string;
      readonly outcome: "declined" | "cancelled";
    }) => Effect.Effect<void>;
  }
>()("@t3tools/secret-provider-core/server/SecretKeeper") {}

const decodeConfigWith = Schema.decodeUnknownOption<Schema.Codec<unknown, unknown>>;

export const make = Effect.fn("SecretKeeper.make")(function* (options: {
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly secretProviders: Effect.Effect<ServerSettings["secretProviders"]>;
}) {
  const context = yield* Effect.context<SecretProviderDriverServices>();
  const keepersByKind = new Map(
    options.drivers.flatMap((driver) =>
      driver.keep === undefined
        ? []
        : [
            [
              driver.kind,
              { keep: driver.keep, decodeConfig: decodeConfigWith(driver.definition.configSchema) },
            ] as const,
          ],
    ),
  );

  // A choice between two keepers is the person's to make, so more than one counts as none. The
  // `keeper` id covers the provider and its decoded setup, so editing either moves no card.
  const current = options.secretProviders.pipe(
    Effect.map((providers) => {
      const usable = Object.entries(providers).flatMap(([id, provider]) => {
        const entry = keepersByKind.get(provider.kind);
        const config = entry === undefined ? Option.none() : entry.decodeConfig(provider.config);
        return entry === undefined || Option.isNone(config)
          ? []
          : [
              {
                keep: entry.keep,
                config: config.value,
                id: JSON.stringify([id, provider.kind, config.value]),
              },
            ];
      });
      return usable.length === 1 ? usable[0] : undefined;
    }),
  );
  const requireCurrent = current.pipe(
    Effect.filterOrFail(
      (found) => found !== undefined,
      () => new SecretKeepError({ reason: "unsupported" }),
    ),
  );
  type Keeper = Effect.Success<typeof requireCurrent>;
  const requireKeeper = (keeper: string) =>
    requireCurrent.pipe(
      Effect.filterOrFail(
        (found) => found.id === keeper,
        () => new SecretKeepError({ reason: "keeper_changed" }),
      ),
    );

  // A lost reply is recovered from the request's state; a retried call would answer the same.
  // A refusal of a request the provider reports fulfilled means it already holds another answer.
  const recover = (found: Keeper, requestKey: string) => (error: SecretKeepError) =>
    error.reason !== "unavailable" && error.reason !== "request_closed"
      ? Effect.fail(error)
      : found.keep
          .status(found.config, { requestKey })
          .pipe(
            Effect.flatMap((state) =>
              state.state === "closed"
                ? Effect.fail(error)
                : error.reason === "unavailable" && state.state === "fulfilled"
                  ? Effect.succeed(state.kept)
                  : Effect.fail(
                      error.reason === "request_closed" && state.state === "fulfilled"
                        ? new SecretKeepError({ reason: "request_fulfilled" })
                        : error,
                    ),
            ),
          );

  const settle = Effect.fn("SecretKeeper.settle")(function* (
    found: Keeper,
    requestKey: string,
    kept: KeptSecret,
    wait: Duration.Input,
  ) {
    return yield* Effect.gen(function* () {
      let latest = kept;
      while (latest.consumer === "pending") {
        yield* Effect.sleep(BINDING_POLL_INTERVAL);
        const state = yield* found.keep.status(found.config, { requestKey });
        if (state.state === "closed")
          return yield* new SecretKeepError({ reason: "request_closed" });
        if (state.state === "fulfilled") latest = state.kept;
      }
      if (latest.consumer !== "bound") {
        return yield* new SecretKeepError({ reason: "consumer_failed" });
      }
      return latest.use;
    }).pipe(
      Effect.timeoutOrElse({
        duration: wait,
        orElse: () => Effect.fail(new SecretKeepError({ reason: "consumer_pending" })),
      }),
    );
  });

  const ask: SecretKeeper["Service"]["ask"] = Effect.fn("SecretKeeper.ask")(function* ({
    keeper,
    ...input
  }) {
    const found = yield* keeper === undefined ? requireCurrent : requireKeeper(keeper);
    const answer = yield* found.keep.ask(found.config, input);
    return "existing" in answer && answer.existing.consumer === "bound"
      ? { reused: answer.existing.use }
      : { ask: true as const, keeper: found.id };
  }, Effect.provideContext(context));

  const keep: SecretKeeper["Service"]["keep"] = Effect.fn("SecretKeeper.keep")(function* ({
    keeper,
    requestKey,
    name,
    value,
    wait,
  }) {
    const found = yield* requireKeeper(keeper);
    const kept = yield* found.keep
      .fulfil(found.config, { requestKey, name, value })
      .pipe(Effect.catch(recover(found, requestKey)));
    return yield* settle(found, requestKey, kept, wait);
  }, Effect.provideContext(context));

  const find: SecretKeeper["Service"]["find"] = Effect.fn("SecretKeeper.find")(function* (input) {
    const query = input.query.trim();
    if (query === "") return [];
    const found = yield* requireKeeper(input.keeper);
    const names = yield* found.keep
      .find(found.config, { requestKey: input.requestKey, query })
      .pipe(
        Effect.catchIf(
          (error) => error.reason === "request_closed",
          (error) =>
            found.keep
              .status(found.config, { requestKey: input.requestKey })
              .pipe(
                Effect.flatMap((state) =>
                  Effect.fail(
                    state.state !== "fulfilled"
                      ? error
                      : new SecretKeepError({ reason: "request_fulfilled" }),
                  ),
                ),
              ),
        ),
      );
    return names.slice(0, MAX_FIND_RESULTS);
  }, Effect.provideContext(context));

  const pick: SecretKeeper["Service"]["pick"] = Effect.fn("SecretKeeper.pick")(function* ({
    keeper,
    requestKey,
    name,
    wait,
  }) {
    const found = yield* requireKeeper(keeper);
    const kept = yield* found.keep
      .pick(found.config, { requestKey, name })
      .pipe(Effect.catch(recover(found, requestKey)));
    return yield* settle(found, requestKey, kept, wait);
  }, Effect.provideContext(context));

  const close: SecretKeeper["Service"]["close"] = ({ keeper, ...input }) =>
    requireKeeper(keeper).pipe(
      Effect.flatMap((found) => found.keep.close(found.config, input)),
      Effect.catch((error) =>
        Effect.logWarning("Could not close a kept-secret request", { reason: error.reason }),
      ),
      Effect.withSpan("SecretKeeper.close"),
      Effect.provideContext(context),
    );

  return SecretKeeper.of({ ask, keep, find, pick, close });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretKeeper, make(options));
