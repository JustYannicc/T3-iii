// A secret provider that keeps keys for one consumer, as the keep capability describes. It outlives
// any one server (a restart is a new SecretKeeper over the same backend), and a key is usable only
// once its consumer reports it bound.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecretProviderId, SecretProviderKind, type ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { defineSecretProviderDriver } from "./driver.ts";
import {
  type KeptSecret,
  type KeptUse,
  SecretKeepError,
  type SecretKeepPurpose,
  type SecretKeepRequestState,
} from "./keeping.ts";
import * as SecretKeeper from "./SecretKeeper.ts";
import { defineSecretProvider } from "../shared/definition.ts";

export const KEEPER_KIND = SecretProviderKind.make("fake_keeper");

const samePurpose = (a: SecretKeepPurpose, b: SecretKeepPurpose) =>
  a.project === b.project &&
  a.service === b.service &&
  a.site === b.site &&
  a.account === b.account;

export const fakeKeepingBackend = () => {
  const secrets = new Map<string, { value: string; findable: boolean; generation: number }>();
  const loans: Array<{
    name: string;
    generation: number;
    purpose: SecretKeepPurpose;
    use: KeptUse;
  }> = [];
  const requests = new Map<
    string,
    {
      purpose: SecretKeepPurpose;
      state: "pending" | "fulfilled" | "closed";
      kept?: { name: string; generation: number; use: KeptUse };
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
    /** The consumer's account for a key asked for with no account. */
    defaultAccount: "main",
    /** Runs as each call reaches the provider, so a test can wait for one. */
    onCall: (_call: string): Effect.Effect<void> => Effect.void,
  };
  const calls: Array<string> = [];
  let generation = 0;

  const consumerOf = (request: { bindPolls: number }) =>
    knobs.bindAfterPolls === -1 || request.bindPolls < knobs.bindAfterPolls
      ? "pending"
      : knobs.bindOutcome;
  const keptOf = (request: {
    bindPolls: number;
    kept?: { name: string; use: KeptUse };
  }): KeptSecret => {
    const { name, use } = request.kept!;
    const consumer = consumerOf(request);
    return consumer === "bound" ? { name, consumer, use } : { name, consumer };
  };
  const lend = (requestKey: string, name: string) => {
    const request = requests.get(requestKey);
    if (request === undefined || request.state === "closed") {
      return Effect.fail(new SecretKeepError({ reason: "request_closed" }));
    }
    if (request.kept !== undefined) {
      return request.kept.name === name
        ? Effect.succeed(keptOf(request))
        : Effect.fail(new SecretKeepError({ reason: "request_closed" }));
    }
    const secret = secrets.get(name)!;
    const { service, site, account } = request.purpose;
    const use: KeptUse = {
      name,
      service,
      ...(site === undefined ? {} : { site }),
      account: account ?? knobs.defaultAccount,
    };
    request.state = "fulfilled";
    request.kept = { name, generation: secret.generation, use };
    if (knobs.bindOutcome === "bound") {
      loans.push({ name, generation: secret.generation, purpose: request.purpose, use });
    }
    return Effect.succeed(keptOf(request));
  };
  const guard = <A>(call: string, effect: () => Effect.Effect<A, SecretKeepError>) =>
    Effect.suspend(() => {
      calls.push(call);
      return knobs
        .onCall(call)
        .pipe(
          Effect.andThen(
            knobs.unreachable
              ? Effect.fail(new SecretKeepError({ reason: "unavailable" }))
              : effect(),
          ),
        );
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
        guard<{ readonly existing: KeptSecret } | { readonly pending: true }>("ask", () => {
          const known = requests.get(input.requestKey);
          if (known !== undefined && !samePurpose(known.purpose, input.purpose)) {
            return Effect.fail(new SecretKeepError({ reason: "purpose_mismatch" }));
          }
          const live = loans.find(
            (loan) =>
              loan.name === input.name &&
              samePurpose(loan.purpose, input.purpose) &&
              secrets.get(loan.name)?.generation === loan.generation,
          );
          const request = known ?? { purpose: input.purpose, state: "pending", bindPolls: 0 };
          requests.set(input.requestKey, request);
          if (live === undefined) return Effect.succeed({ pending: true as const });
          const consumer = consumerOf(request);
          return Effect.succeed({
            existing:
              consumer === "bound"
                ? { name: live.name, consumer, use: live.use }
                : { name: live.name, consumer },
          });
        }),
      fulfil: (_config, input) =>
        guard("fulfil", () => {
          const request = requests.get(input.requestKey);
          if (request === undefined || request.state === "closed") {
            return Effect.fail(new SecretKeepError({ reason: "request_closed" }));
          }
          if (request.kept === undefined && secrets.has(input.name)) {
            return Effect.fail(new SecretKeepError({ reason: "name_taken" }));
          }
          if (request.kept === undefined) {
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
          return Effect.succeed({ state: "fulfilled" as const, kept: keptOf(request) });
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
    /** Every open request expires at the provider. */
    expirePending: () => {
      for (const request of requests.values()) {
        if (request.state === "pending") request.state = "closed";
      }
    },
    /** Deleting and remaking a name gives it a new generation, which ends its loans. */
    remake: (name: string, value: string) => {
      generation += 1;
      secrets.set(name, { value, findable: false, generation });
    },
  };
};

export const fakeKeeperProviders: ServerSettings["secretProviders"] = {
  [SecretProviderId.make("keeper")]: { kind: KEEPER_KIND, label: "Keeper", config: {} },
};

/** A SecretKeeper over `backend`; build it again for a server restart. */
export const fakeKeeperLayer = (
  backend: ReturnType<typeof fakeKeepingBackend>,
  providers: ServerSettings["secretProviders"] = fakeKeeperProviders,
) =>
  SecretKeeper.layer({
    drivers: [backend.driver],
    secretProviders: Effect.succeed(providers),
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
