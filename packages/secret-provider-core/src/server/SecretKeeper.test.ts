import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SecretProviderId, SecretProviderKind, type ServerSettings } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { defineSecretProviderDriver } from "./driver.ts";
import {
  type KeptSecret,
  SecretKeepError,
  type SecretKeepPurpose,
  type SecretKeepRequestState,
} from "./keeping.ts";
import * as SecretKeeper from "./SecretKeeper.ts";
import * as SecretResolver from "./SecretResolver.ts";
import { defineSecretProvider } from "../shared/definition.ts";

const MARKER = "sk-marker-7f3a9c";
const KEEPER_KIND = SecretProviderKind.make("fake_keeper");
const READER_KIND = SecretProviderKind.make("fake_reader");
const keeperId = SecretProviderId.make("keeper");

const purpose = (overrides: Partial<SecretKeepPurpose> = {}): SecretKeepPurpose => ({
  project: "project-1",
  service: "example-api",
  account: "main",
  ...overrides,
});

const samePurpose = (a: SecretKeepPurpose, b: SecretKeepPurpose) =>
  a.project === b.project &&
  a.service === b.service &&
  a.site === b.site &&
  a.account === b.account;

/**
 * A provider that keeps keys for one consumer, as the contract describes: it outlives the server
 * (a restart is a new keeper over the same backend), retries answer the same, and a key is usable
 * only once its consumer reports it bound.
 */
const fakeBackend = () => {
  const secrets = new Map<string, { value: string; findable: boolean; generation: number }>();
  const loans: Array<{ name: string; generation: number; purpose: SecretKeepPurpose }> = [];
  const requests = new Map<
    string,
    {
      purpose: SecretKeepPurpose;
      state: "pending" | "fulfilled" | "closed";
      kept?: KeptSecret & { generation: number };
      bindPolls: number;
    }
  >();
  const knobs = {
    /** Status polls before the consumer reports; -1 never. */
    bindAfterPolls: 0,
    bindOutcome: "bound" as "bound" | "failed",
    /** The next fulfil keeps the key, then loses its reply. */
    loseNextReply: false,
    unreachable: false,
  };
  const calls: Array<string> = [];
  let generation = 0;

  const consumerOf = (request: { bindPolls: number }): KeptSecret["consumer"] =>
    knobs.bindAfterPolls === -1 || request.bindPolls < knobs.bindAfterPolls
      ? "pending"
      : knobs.bindOutcome;
  const lend = (requestKey: string, name: string) => {
    const request = requests.get(requestKey);
    if (request === undefined || request.state === "closed") {
      return Effect.fail(new SecretKeepError({ reason: "request_closed" }));
    }
    if (request.kept !== undefined) {
      return request.kept.name === name
        ? Effect.succeed({ name, consumer: consumerOf(request) })
        : Effect.fail(new SecretKeepError({ reason: "request_closed" }));
    }
    const secret = secrets.get(name)!;
    request.state = "fulfilled";
    request.kept = { name, consumer: "pending", generation: secret.generation };
    if (knobs.bindOutcome === "bound") {
      loans.push({ name, generation: secret.generation, purpose: request.purpose });
    }
    return Effect.succeed({ name, consumer: consumerOf(request) });
  };
  const guard = <A>(call: string, effect: () => Effect.Effect<A, SecretKeepError>) =>
    Effect.suspend(() => {
      calls.push(call);
      return knobs.unreachable
        ? Effect.fail(new SecretKeepError({ reason: "unavailable" }))
        : effect();
    });

  const driver = defineSecretProviderDriver({
    kind: KEEPER_KIND,
    definition: defineSecretProvider({
      kind: KEEPER_KIND,
      label: "Keeper",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("keeper://"),
      referencePlaceholder: "keeper://NAME",
      invalidReferenceMessage: "Use keeper://NAME.",
    }),
    read: (_config, references) => Effect.succeed(references.map(() => undefined)),
    keep: {
      ask: (_config, input) =>
        guard("ask", () => {
          const live = loans.find(
            (loan) =>
              loan.name === input.name &&
              samePurpose(loan.purpose, input.purpose) &&
              secrets.get(loan.name)?.generation === loan.generation,
          );
          if (!requests.has(input.requestKey)) {
            requests.set(input.requestKey, {
              purpose: input.purpose,
              state: "pending",
              bindPolls: 0,
            });
          }
          const request = requests.get(input.requestKey)!;
          return Effect.succeed(
            live === undefined
              ? { pending: true as const }
              : { existing: { name: live.name, consumer: consumerOf(request) } },
          );
        }),
      fulfil: (_config, input) =>
        guard("fulfil", () => {
          const request = requests.get(input.requestKey);
          if (request?.kept === undefined && secrets.has(input.name)) {
            return Effect.fail(new SecretKeepError({ reason: "name_taken" }));
          }
          if (request?.kept === undefined) {
            generation += 1;
            secrets.set(input.name, { value: input.value, findable: false, generation });
          }
          const result = lend(input.requestKey, input.name);
          if (knobs.loseNextReply) {
            knobs.loseNextReply = false;
            return result.pipe(
              Effect.andThen(Effect.fail(new SecretKeepError({ reason: "unavailable" }))),
            );
          }
          return result;
        }),
      find: (_config, input) =>
        guard("find", () =>
          requests.get(input.requestKey)?.state !== "pending"
            ? Effect.fail(new SecretKeepError({ reason: "request_closed" }))
            : Effect.succeed(
                [...secrets.entries()]
                  .filter(
                    ([name, secret]) =>
                      secret.findable && name.toLowerCase().includes(input.query.toLowerCase()),
                  )
                  .map(([name]) => name),
              ),
        ),
      pick: (_config, input) =>
        guard("pick", () =>
          secrets.get(input.name)?.findable === true
            ? lend(input.requestKey, input.name)
            : Effect.fail(new SecretKeepError({ reason: "not_findable" })),
        ),
      status: (_config, input) =>
        guard<SecretKeepRequestState>("status", () => {
          const request = requests.get(input.requestKey);
          if (request === undefined || request.state === "closed") {
            return Effect.succeed({ state: "closed" as const });
          }
          if (request.kept === undefined) return Effect.succeed({ state: "pending" as const });
          request.bindPolls += 1;
          return Effect.succeed({
            state: "fulfilled" as const,
            kept: { name: request.kept.name, consumer: consumerOf(request) },
          });
        }),
      close: (_config, input) =>
        guard("close", () =>
          Effect.sync(() => {
            const request = requests.get(input.requestKey);
            if (request !== undefined && request.state === "pending") request.state = "closed";
          }),
        ),
    },
  });

  return {
    driver,
    secrets,
    calls,
    knobs,
    /** A key the person saved elsewhere and let be found. */
    saveFindable: (name: string, value: string) => {
      generation += 1;
      secrets.set(name, { value, findable: true, generation });
    },
    /** Deleting and remaking a name gives it a new generation, which ends its loans. */
    remake: (name: string, value: string) => {
      generation += 1;
      secrets.set(name, { value, findable: false, generation });
    },
  };
};

const readerDriver = defineSecretProviderDriver({
  kind: READER_KIND,
  definition: defineSecretProvider({
    kind: READER_KIND,
    label: "Reader",
    configSchema: Schema.Struct({}),
    isReference: (reference) => reference.startsWith("reader://"),
    referencePlaceholder: "reader://item",
    invalidReferenceMessage: "Use reader://item.",
  }),
  read: (_config, references) => Effect.succeed(references.map(() => "from-reader")),
});

const keeperProviders: ServerSettings["secretProviders"] = {
  [keeperId]: { kind: KEEPER_KIND, label: "Keeper", config: {} },
};

const keeperLayer = (
  backend: ReturnType<typeof fakeBackend>,
  providers: ServerSettings["secretProviders"] = keeperProviders,
) =>
  SecretKeeper.layer({
    drivers: [backend.driver, readerDriver],
    secretProviders: Effect.succeed(providers),
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

/** A fresh keeper over the same backend, as after a server restart. */
const withKeeper = <A, E>(
  backend: ReturnType<typeof fakeBackend>,
  body: (keeper: SecretKeeper.SecretKeeper["Service"]) => Effect.Effect<A, E>,
  providers?: ServerSettings["secretProviders"],
) =>
  Effect.gen(function* () {
    return yield* body(yield* SecretKeeper.SecretKeeper);
  }).pipe(Effect.provide(keeperLayer(backend, providers)));

const keepNew = (keeper: SecretKeeper.SecretKeeper["Service"], requestKey: string, p = purpose()) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* keeper.ask({ requestKey, purpose: p, name: "EXAMPLE_KEY" }), {
      ask: true,
    });
    return yield* keeper.keep({ requestKey, name: "EXAMPLE_KEY", value: MARKER, wait: "1 minute" });
  });

describe("SecretKeeper", () => {
  it.effect("is unavailable, and reads go on as before, when no provider can keep keys", () => {
    const backend = fakeBackend();
    const readerOnly: ServerSettings["secretProviders"] = {
      [SecretProviderId.make("reader")]: { kind: READER_KIND, label: "Reader", config: {} },
    };
    return Effect.gen(function* () {
      yield* withKeeper(
        backend,
        (keeper) =>
          Effect.gen(function* () {
            assert.isFalse(yield* keeper.available);
            const refused = yield* keeper
              .ask({ requestKey: "card-1", purpose: purpose(), name: "EXAMPLE_KEY" })
              .pipe(Effect.flip);
            assert.strictEqual(refused.reason, "unsupported");
            yield* keeper.close({ requestKey: "card-1", outcome: "declined" });
          }),
        readerOnly,
      );
      const values = yield* Effect.gen(function* () {
        const resolver = yield* SecretResolver.SecretResolver;
        return yield* resolver.read([
          { provider: SecretProviderId.make("reader"), reference: "reader://item" },
        ]);
      }).pipe(
        Effect.provide(
          SecretResolver.layer({
            drivers: [backend.driver, readerDriver],
            secretProviders: Effect.succeed(readerOnly),
          }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      );
      assert.deepStrictEqual(values, ["from-reader"]);
      assert.deepStrictEqual(backend.calls, []);
    });
  });

  it.effect("never picks between two providers that could keep a key", () => {
    const backend = fakeBackend();
    return withKeeper(
      backend,
      (keeper) =>
        Effect.gen(function* () {
          assert.isFalse(yield* keeper.available);
          const refused = yield* keeper
            .ask({ requestKey: "card-1", purpose: purpose(), name: "EXAMPLE_KEY" })
            .pipe(Effect.flip);
          assert.strictEqual(refused.reason, "unsupported");
        }),
      {
        ...keeperProviders,
        [SecretProviderId.make("keeper-2")]: { kind: KEEPER_KIND, label: "Other", config: {} },
      },
    );
  });

  it.effect(
    "a key kept once is reused by name in a later card, after a restart, for that exact use only",
    () => {
      const backend = fakeBackend();
      return Effect.gen(function* () {
        assert.deepStrictEqual(yield* withKeeper(backend, (keeper) => keepNew(keeper, "card-1")), {
          name: "EXAMPLE_KEY",
        });
        yield* withKeeper(backend, (keeper) =>
          Effect.gen(function* () {
            let card = 10;
            const ask = (p: SecretKeepPurpose, name?: string) =>
              keeper.ask({
                requestKey: `card-${(card += 1)}`,
                purpose: p,
                ...(name === undefined ? {} : { name }),
              });
            assert.deepStrictEqual(yield* ask(purpose(), "EXAMPLE_KEY"), {
              reused: { name: "EXAMPLE_KEY" },
            });
            // No name, another project, service or account: the card asks.
            assert.deepStrictEqual(yield* ask(purpose()), { ask: true });
            assert.deepStrictEqual(yield* ask(purpose({ project: "project-2" }), "EXAMPLE_KEY"), {
              ask: true,
            });
            assert.deepStrictEqual(yield* ask(purpose({ service: "other-api" }), "EXAMPLE_KEY"), {
              ask: true,
            });
            assert.deepStrictEqual(yield* ask(purpose({ account: "other" }), "EXAMPLE_KEY"), {
              ask: true,
            });
          }),
        );
        // The other project cannot take the same name by typing a new value either.
        const taken = yield* withKeeper(backend, (keeper) =>
          keepNew(keeper, "card-other", purpose({ project: "project-2" })),
        ).pipe(Effect.flip);
        assert.strictEqual(taken.reason, "name_taken");
        // A deleted and remade key is a new key: the card asks again.
        backend.remake("EXAMPLE_KEY", "sk-new");
        assert.deepStrictEqual(
          yield* withKeeper(backend, (keeper) =>
            keeper.ask({ requestKey: "card-9", purpose: purpose(), name: "EXAMPLE_KEY" }),
          ),
          { ask: true },
        );
      });
    },
  );

  it.effect("an existing key the person finds and picks on the card is reused afterwards", () => {
    const backend = fakeBackend();
    backend.saveFindable("EXAMPLE_KEY", MARKER);
    backend.saveFindable("OTHER_TOKEN", "sk-other");
    backend.remake("HIDDEN_KEY", "sk-hidden");
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* keeper.ask({ requestKey: "card-1", purpose: purpose(), name: "EXAMPLE_KEY" }),
          { ask: true },
        );
        assert.deepStrictEqual(yield* keeper.find({ requestKey: "card-1", query: "  " }), []);
        assert.deepStrictEqual(yield* keeper.find({ requestKey: "card-1", query: "key" }), [
          "EXAMPLE_KEY",
        ]);
        const hidden = yield* keeper
          .pick({ requestKey: "card-1", name: "HIDDEN_KEY", wait: "1 minute" })
          .pipe(Effect.flip);
        assert.strictEqual(hidden.reason, "not_findable");
        assert.deepStrictEqual(
          yield* keeper.pick({ requestKey: "card-1", name: "EXAMPLE_KEY", wait: "1 minute" }),
          { name: "EXAMPLE_KEY" },
        );
        assert.deepStrictEqual(
          yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: "EXAMPLE_KEY" }),
          { reused: { name: "EXAMPLE_KEY" } },
        );
        // Find only answers for a card still waiting.
        const closed = yield* keeper.find({ requestKey: "card-1", query: "key" }).pipe(Effect.flip);
        assert.strictEqual(closed.reason, "request_closed");
      }),
    );
  });

  it.effect("a kept key whose reply was lost is recovered from the provider", () => {
    const backend = fakeBackend();
    backend.knobs.loseNextReply = true;
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* keepNew(keeper, "card-1"), { name: "EXAMPLE_KEY" });
        assert.include(backend.calls, "status");
        // A retry of the same card answers the same, and does not keep a second copy.
        assert.deepStrictEqual(
          yield* keeper.keep({
            requestKey: "card-1",
            name: "EXAMPLE_KEY",
            value: MARKER,
            wait: "1 minute",
          }),
          { name: "EXAMPLE_KEY" },
        );
        assert.strictEqual(backend.secrets.size, 1);
      }),
    );
  });

  it.effect("an unreachable provider is reported as such, not as saved", () => {
    const backend = fakeBackend();
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        yield* keeper.ask({ requestKey: "card-1", purpose: purpose(), name: "EXAMPLE_KEY" });
        backend.knobs.unreachable = true;
        const lost = yield* keeper
          .keep({ requestKey: "card-1", name: "EXAMPLE_KEY", value: MARKER, wait: "1 minute" })
          .pipe(Effect.flip);
        assert.strictEqual(lost.reason, "unavailable");
        yield* keeper.close({ requestKey: "card-1", outcome: "cancelled" });
      }),
    );
  });

  it.effect("waits for a consumer that binds late, and only then reports the key usable", () => {
    const backend = fakeBackend();
    backend.knobs.bindAfterPolls = 2;
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(keepNew(keeper, "card-1"));
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isUndefined(fiber.pollUnsafe());
        yield* TestClock.adjust(Duration.seconds(1));
        assert.deepStrictEqual(yield* Fiber.join(fiber), { name: "EXAMPLE_KEY" });
      }),
    );
  });

  it.effect("a consumer that never binds, or fails, never counts as usable", () => {
    const pending = fakeBackend();
    pending.knobs.bindAfterPolls = -1;
    const failed = fakeBackend();
    failed.knobs.bindOutcome = "failed";
    return Effect.gen(function* () {
      yield* withKeeper(pending, (keeper) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            keeper.ask({ requestKey: "card-1", purpose: purpose(), name: "EXAMPLE_KEY" }).pipe(
              Effect.andThen(
                keeper.keep({
                  requestKey: "card-1",
                  name: "EXAMPLE_KEY",
                  value: MARKER,
                  wait: "5 seconds",
                }),
              ),
              Effect.flip,
            ),
          );
          yield* TestClock.adjust(Duration.seconds(5));
          assert.strictEqual((yield* Fiber.join(fiber)).reason, "consumer_pending");
          assert.deepStrictEqual(
            yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: "EXAMPLE_KEY" }),
            { ask: true },
          );
        }),
      );
      yield* withKeeper(failed, (keeper) =>
        Effect.gen(function* () {
          const error = yield* keepNew(keeper, "card-1").pipe(Effect.flip);
          assert.strictEqual(error.reason, "consumer_failed");
          assert.deepStrictEqual(
            yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: "EXAMPLE_KEY" }),
            { ask: true },
          );
        }),
      );
    });
  });

  it.effect("the value appears in no answer, error or span", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const backend = fakeBackend();
    backend.knobs.loseNextReply = true;
    return Effect.gen(function* () {
      const outcomes: Array<unknown> = [];
      yield* withKeeper(backend, (keeper) =>
        Effect.gen(function* () {
          outcomes.push(yield* keepNew(keeper, "card-1"));
          outcomes.push(
            yield* keepNew(keeper, "card-2", purpose({ project: "project-2" })).pipe(Effect.flip),
          );
          outcomes.push(
            yield* keeper.ask({ requestKey: "card-3", purpose: purpose(), name: "EXAMPLE_KEY" }),
          );
        }),
      );
      const seen = JSON.stringify([
        outcomes,
        outcomes.map(String),
        spans.map((span) => [span.name, [...span.attributes.entries()], span.events]),
      ]);
      assert.isTrue(spans.length > 0);
      assert.notInclude(seen, MARKER);
    }).pipe(Effect.withTracer(tracer));
  });
});
