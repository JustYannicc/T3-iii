// Keeps keys through the one configured secret provider that can, and reports a key as usable
// only once that provider's consumer holds it. Holds nothing itself: every call is keyed by the
// card's stable request key, so a restart or a lost reply is recovered from the provider.
import type { ServerSettings } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { SecretProviderDriver, SecretProviderDriverServices } from "./driver.ts";
import { type KeptSecret, SecretKeepError, type SecretKeepPurpose } from "./keeping.ts";

const MAX_FIND_RESULTS = 20;
const BINDING_POLL_INTERVAL = Duration.seconds(1);

export class SecretKeeper extends Context.Service<
  SecretKeeper,
  {
    /** Whether a configured provider can keep keys. */
    readonly available: Effect.Effect<boolean>;
    /** `reused` only for an exact match whose consumer holds the key; otherwise the card asks. */
    readonly ask: (input: {
      readonly requestKey: string;
      readonly purpose: SecretKeepPurpose;
      readonly name?: string;
    }) => Effect.Effect<
      { readonly reused: { readonly name: string } } | { readonly ask: true },
      SecretKeepError
    >;
    /** Keeps a value the person typed; succeeds only once the consumer holds it. */
    readonly keep: (input: {
      readonly requestKey: string;
      readonly name: string;
      readonly value: string;
      readonly wait: Duration.Input;
    }) => Effect.Effect<{ readonly name: string }, SecretKeepError>;
    /** Names for the person's query, for the card only. */
    readonly find: (input: {
      readonly requestKey: string;
      readonly query: string;
    }) => Effect.Effect<ReadonlyArray<string>, SecretKeepError>;
    /** Lends a key the person picked from `find`; succeeds only once the consumer holds it. */
    readonly pick: (input: {
      readonly requestKey: string;
      readonly name: string;
      readonly wait: Duration.Input;
    }) => Effect.Effect<{ readonly name: string }, SecretKeepError>;
    /** Ends a card's request at the provider. Never fails: an unclosed request expires there. */
    readonly close: (input: {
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

  // A choice between two keepers is the person's to make, so more than one counts as none.
  const keeper = options.secretProviders.pipe(
    Effect.map((providers) => {
      const usable = Object.values(providers).flatMap((provider) => {
        const entry = keepersByKind.get(provider.kind);
        const config = entry === undefined ? Option.none() : entry.decodeConfig(provider.config);
        return entry === undefined || Option.isNone(config)
          ? []
          : [{ keep: entry.keep, config: config.value }];
      });
      return usable.length === 1 ? usable[0] : undefined;
    }),
  );
  const requireKeeper = keeper.pipe(
    Effect.filterOrFail(
      (found) => found !== undefined,
      () => new SecretKeepError({ reason: "unsupported" }),
    ),
  );

  type Keeper = Effect.Success<typeof requireKeeper>;

  // A lost reply is recovered from the request's state; a retried call would answer the same.
  const recover = (found: Keeper, requestKey: string) => (error: SecretKeepError) =>
    error.reason !== "unavailable"
      ? Effect.fail(error)
      : found.keep
          .status(found.config, { requestKey })
          .pipe(
            Effect.flatMap((state) =>
              state.state === "fulfilled" ? Effect.succeed(state.kept) : Effect.fail(error),
            ),
          );

  const settle = Effect.fn("SecretKeeper.settle")(function* (
    found: Keeper,
    requestKey: string,
    kept: KeptSecret,
    wait: Duration.Input,
  ) {
    return yield* Effect.gen(function* () {
      let current = kept;
      while (current.consumer === "pending") {
        yield* Effect.sleep(BINDING_POLL_INTERVAL);
        const state = yield* found.keep.status(found.config, { requestKey });
        if (state.state === "closed")
          return yield* new SecretKeepError({ reason: "request_closed" });
        if (state.state === "fulfilled") current = state.kept;
      }
      if (current.consumer === "failed") {
        return yield* new SecretKeepError({ reason: "consumer_failed" });
      }
      return { name: current.name };
    }).pipe(
      Effect.timeoutOrElse({
        duration: wait,
        orElse: () => Effect.fail(new SecretKeepError({ reason: "consumer_pending" })),
      }),
    );
  });

  const available: SecretKeeper["Service"]["available"] = keeper.pipe(
    Effect.map((found) => found !== undefined),
  );

  const ask: SecretKeeper["Service"]["ask"] = Effect.fn("SecretKeeper.ask")(function* (input) {
    const found = yield* requireKeeper;
    const answer = yield* found.keep.ask(found.config, input);
    return "existing" in answer && answer.existing.consumer === "bound"
      ? { reused: { name: answer.existing.name } }
      : { ask: true as const };
  }, Effect.provideContext(context));

  const keep: SecretKeeper["Service"]["keep"] = Effect.fn("SecretKeeper.keep")(function* ({
    requestKey,
    name,
    value,
    wait,
  }) {
    const found = yield* requireKeeper;
    const kept = yield* found.keep
      .fulfil(found.config, { requestKey, name, value })
      .pipe(Effect.catch(recover(found, requestKey)));
    return yield* settle(found, requestKey, kept, wait);
  }, Effect.provideContext(context));

  const find: SecretKeeper["Service"]["find"] = Effect.fn("SecretKeeper.find")(function* (input) {
    const query = input.query.trim();
    if (query === "") return [];
    const found = yield* requireKeeper;
    const names = yield* found.keep.find(found.config, { requestKey: input.requestKey, query });
    return names.slice(0, MAX_FIND_RESULTS);
  }, Effect.provideContext(context));

  const pick: SecretKeeper["Service"]["pick"] = Effect.fn("SecretKeeper.pick")(function* ({
    requestKey,
    name,
    wait,
  }) {
    const found = yield* requireKeeper;
    const kept = yield* found.keep
      .pick(found.config, { requestKey, name })
      .pipe(Effect.catch(recover(found, requestKey)));
    return yield* settle(found, requestKey, kept, wait);
  }, Effect.provideContext(context));

  const close: SecretKeeper["Service"]["close"] = (input) =>
    keeper.pipe(
      Effect.flatMap((found) =>
        found === undefined ? Effect.void : found.keep.close(found.config, input),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not close a kept-secret request", { reason: error.reason }),
      ),
      Effect.withSpan("SecretKeeper.close"),
      Effect.provideContext(context),
    );

  return SecretKeeper.of({ available, ask, keep, find, pick, close });
});

export const layer = (options: Parameters<typeof make>[0]) =>
  Layer.effect(SecretKeeper, make(options));
