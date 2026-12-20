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
import type { SecretKeepPurpose } from "./keeping.ts";
import {
  fakeKeeperLayer as keeperLayer,
  fakeKeeperProviders as keeperProviders,
  fakeKeepingBackend as fakeBackend,
  KEEPER_KIND,
} from "./SecretKeeper.testkit.ts";
import * as SecretKeeper from "./SecretKeeper.ts";
import * as SecretResolver from "./SecretResolver.ts";
import { defineSecretProvider } from "../shared/definition.ts";

const MARKER = "sk-marker-7f3a9c";
const READER_KIND = SecretProviderKind.make("fake_reader");
const NAME = "EXAMPLE_KEY";
const use = { name: NAME, service: "example-api", account: "main" };

const purpose = (overrides: Partial<SecretKeepPurpose> = {}): SecretKeepPurpose => ({
  project: "project-1",
  service: "example-api",
  account: "main",
  ...overrides,
});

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

type Keeper = SecretKeeper.SecretKeeper["Service"];

/** A fresh keeper over the same backend, as after a server restart. */
const withKeeper = <A, E>(
  backend: ReturnType<typeof fakeBackend>,
  body: (keeper: Keeper) => Effect.Effect<A, E>,
  providers?: ServerSettings["secretProviders"],
) =>
  Effect.gen(function* () {
    return yield* body(yield* SecretKeeper.SecretKeeper);
  }).pipe(Effect.provide(keeperLayer(backend, providers)));

/** Opens a card and returns the keeper it is pinned to. */
const open = (keeper: Keeper, requestKey: string, p = purpose(), name: string | undefined = NAME) =>
  Effect.gen(function* () {
    const asked = yield* keeper.ask({
      requestKey,
      purpose: p,
      ...(name === undefined ? {} : { name }),
    });
    if (!("ask" in asked)) return assert.fail("expected a card");
    return asked.keeper;
  });

const keepNew = (keeper: Keeper, requestKey: string, p = purpose()) =>
  Effect.gen(function* () {
    const pinned = yield* open(keeper, requestKey, p);
    return yield* keeper.keep({
      keeper: pinned,
      requestKey,
      name: NAME,
      value: MARKER,
      wait: "1 minute",
    });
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
            const refused = yield* keeper
              .ask({ requestKey: "card-1", purpose: purpose(), name: NAME })
              .pipe(Effect.flip);
            assert.strictEqual(refused.reason, "unsupported");
            yield* keeper.close({ keeper: "any", requestKey: "card-1", outcome: "declined" });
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
          const refused = yield* keeper
            .ask({ requestKey: "card-1", purpose: purpose(), name: NAME })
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
        assert.deepStrictEqual(
          yield* withKeeper(backend, (keeper) => keepNew(keeper, "card-1")),
          use,
        );
        yield* withKeeper(backend, (keeper) =>
          Effect.gen(function* () {
            let card = 10;
            const ask = (p: SecretKeepPurpose, name?: string) =>
              keeper.ask({
                requestKey: `card-${(card += 1)}`,
                purpose: p,
                ...(name === undefined ? {} : { name }),
              });
            assert.deepStrictEqual(yield* ask(purpose(), NAME), { reused: use });
            // No name, another project, service or account: the card asks.
            for (const asked of [
              yield* ask(purpose()),
              yield* ask(purpose({ project: "project-2" }), NAME),
              yield* ask(purpose({ service: "other-api" }), NAME),
              yield* ask(purpose({ account: "other" }), NAME),
            ]) {
              assert.isTrue("ask" in asked);
            }
          }),
        );
        // The other project cannot take the same name by typing a new value either.
        const taken = yield* withKeeper(backend, (keeper) =>
          keepNew(keeper, "card-other", purpose({ project: "project-2" })),
        ).pipe(Effect.flip);
        assert.strictEqual(taken.reason, "name_taken");
        // A deleted and remade key is a new key: the card asks again.
        backend.remake(NAME, "sk-new");
        const remade = yield* withKeeper(backend, (keeper) =>
          keeper.ask({ requestKey: "card-9", purpose: purpose(), name: NAME }),
        );
        assert.isTrue("ask" in remade);
      });
    },
  );

  it.effect("reports the account the consumer bound, also when it was left to the default", () => {
    const backend = fakeBackend();
    backend.knobs.defaultAccount = "work";
    const noAccount: SecretKeepPurpose = { project: "project-1", service: "example-api" };
    return Effect.gen(function* () {
      const kept = yield* withKeeper(backend, (keeper) => keepNew(keeper, "card-1", noAccount));
      assert.deepStrictEqual(kept, { ...use, account: "work" });
      // A named account is created for its own key, beside the default one.
      const named = yield* withKeeper(backend, (keeper) =>
        Effect.gen(function* () {
          const pinned = yield* open(
            keeper,
            "card-2",
            purpose({ account: "staging" }),
            "OTHER_KEY",
          );
          return yield* keeper.keep({
            keeper: pinned,
            requestKey: "card-2",
            name: "OTHER_KEY",
            value: "sk-other",
            wait: "1 minute",
          });
        }),
      );
      assert.deepStrictEqual(named, {
        name: "OTHER_KEY",
        service: "example-api",
        account: "staging",
      });
      // The default changes, then the server restarts: reuse reports where the key really is.
      backend.knobs.defaultAccount = "personal";
      assert.deepStrictEqual(
        yield* withKeeper(backend, (keeper) =>
          keeper.ask({ requestKey: "card-3", purpose: noAccount, name: NAME }),
        ),
        { reused: { ...use, account: "work" } },
      );
    });
  });

  it.effect("a retry of a card must ask for the same purpose", () => {
    const backend = fakeBackend();
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        yield* open(keeper, "card-1");
        assert.isTrue(
          "ask" in (yield* keeper.ask({ requestKey: "card-1", purpose: purpose(), name: NAME })),
        );
        const moved = yield* keeper
          .ask({ requestKey: "card-1", purpose: purpose({ account: "other" }), name: NAME })
          .pipe(Effect.flip);
        assert.strictEqual(moved.reason, "purpose_mismatch");
      }),
    );
  });

  it.effect(
    "an answer never reaches a provider other than the one its card was opened with",
    () => {
      const backend = fakeBackend();
      const other = fakeBackend();
      const moved: ServerSettings["secretProviders"] = {
        [SecretProviderId.make("keeper-new")]: { kind: KEEPER_KIND, label: "New", config: {} },
      };
      return Effect.gen(function* () {
        const pinned = yield* withKeeper(backend, (keeper) => open(keeper, "card-1"));
        const changed = yield* withKeeper(
          other,
          (keeper) =>
            Effect.gen(function* () {
              const errors = [
                yield* keeper
                  .keep({
                    keeper: pinned,
                    requestKey: "card-1",
                    name: NAME,
                    value: MARKER,
                    wait: "1 minute",
                  })
                  .pipe(Effect.flip),
                yield* keeper
                  .pick({ keeper: pinned, requestKey: "card-1", name: NAME, wait: "1 minute" })
                  .pipe(Effect.flip),
                yield* keeper
                  .find({ keeper: pinned, requestKey: "card-1", query: "key" })
                  .pipe(Effect.flip),
              ];
              yield* keeper.close({ keeper: pinned, requestKey: "card-1", outcome: "cancelled" });
              return errors.map((error) => error.reason);
            }),
          moved,
        );
        assert.deepStrictEqual(changed, ["keeper_changed", "keeper_changed", "keeper_changed"]);
        assert.deepStrictEqual(other.calls, []);
      });
    },
  );

  it.effect("an existing key the person finds and picks on the card is reused afterwards", () => {
    const backend = fakeBackend();
    backend.saveFindable(NAME, MARKER);
    backend.saveFindable("OTHER_TOKEN", "sk-other");
    backend.remake("HIDDEN_KEY", "sk-hidden");
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        const pinned = yield* open(keeper, "card-1");
        const card = { keeper: pinned, requestKey: "card-1" };
        assert.deepStrictEqual(yield* keeper.find({ ...card, query: "  " }), []);
        assert.deepStrictEqual(yield* keeper.find({ ...card, query: "key" }), [NAME]);
        const hidden = yield* keeper
          .pick({ ...card, name: "HIDDEN_KEY", wait: "1 minute" })
          .pipe(Effect.flip);
        assert.strictEqual(hidden.reason, "not_findable");
        assert.deepStrictEqual(yield* keeper.pick({ ...card, name: NAME, wait: "1 minute" }), use);
        assert.deepStrictEqual(
          yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: NAME }),
          { reused: use },
        );
        // Find only answers for a card still waiting.
        const closed = yield* keeper.find({ ...card, query: "key" }).pipe(Effect.flip);
        assert.strictEqual(closed.reason, "request_fulfilled");
      }),
    );
  });

  it.effect("a kept key whose reply was lost is recovered from the provider", () => {
    const backend = fakeBackend();
    backend.knobs.loseNextReply = true;
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        const pinned = yield* open(keeper, "card-1");
        const answer = keeper.keep({
          keeper: pinned,
          requestKey: "card-1",
          name: NAME,
          value: MARKER,
          wait: "1 minute",
        });
        assert.deepStrictEqual(yield* answer, use);
        assert.include(backend.calls, "status");
        // A retry of the same card answers the same, and does not keep a second copy.
        assert.deepStrictEqual(yield* answer, use);
        assert.strictEqual(backend.secrets.size, 1);
      }),
    );
  });

  it.effect("an unreachable provider is reported as such, not as saved", () => {
    const backend = fakeBackend();
    return withKeeper(backend, (keeper) =>
      Effect.gen(function* () {
        const pinned = yield* open(keeper, "card-1");
        backend.knobs.unreachable = true;
        const lost = yield* keeper
          .keep({
            keeper: pinned,
            requestKey: "card-1",
            name: NAME,
            value: MARKER,
            wait: "1 minute",
          })
          .pipe(Effect.flip);
        assert.strictEqual(lost.reason, "unavailable");
        yield* keeper.close({ keeper: pinned, requestKey: "card-1", outcome: "cancelled" });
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
        assert.deepStrictEqual(yield* Fiber.join(fiber), use);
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
          const pinned = yield* open(keeper, "card-1");
          const fiber = yield* Effect.forkChild(
            keeper
              .keep({
                keeper: pinned,
                requestKey: "card-1",
                name: NAME,
                value: MARKER,
                wait: "5 seconds",
              })
              .pipe(Effect.flip),
          );
          yield* TestClock.adjust(Duration.seconds(5));
          assert.strictEqual((yield* Fiber.join(fiber)).reason, "consumer_pending");
          // The card already holds that key: another name or a search is refused, not ended.
          const card = { keeper: pinned, requestKey: "card-1" };
          const renamed = yield* keeper
            .keep({ ...card, name: "OTHER_KEY", value: MARKER, wait: "1 second" })
            .pipe(Effect.flip);
          assert.strictEqual(renamed.reason, "request_fulfilled");
          const searched = yield* keeper.find({ ...card, query: "key" }).pipe(Effect.flip);
          assert.strictEqual(searched.reason, "request_fulfilled");
          const again = yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: NAME });
          assert.isTrue("ask" in again);
        }),
      );
      yield* withKeeper(failed, (keeper) =>
        Effect.gen(function* () {
          const error = yield* keepNew(keeper, "card-1").pipe(Effect.flip);
          assert.strictEqual(error.reason, "consumer_failed");
          const again = yield* keeper.ask({ requestKey: "card-2", purpose: purpose(), name: NAME });
          assert.isTrue("ask" in again);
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
            yield* keeper.ask({ requestKey: "card-3", purpose: purpose(), name: NAME }),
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
