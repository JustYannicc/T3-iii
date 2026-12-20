// A secret provider may keep a key a person typed or picked, and lend it by name to one consumer
// the provider owns, such as a relay that calls one service. Its value never comes back here.
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** What a kept key is for. Reuse needs every field to match exactly. */
export interface SecretKeepPurpose {
  /** The server's own project id; a key kept for one project is never offered to another. */
  readonly project: string;
  readonly service: string;
  readonly site?: string;
  readonly account?: string;
}

/** Where the consumer actually uses a key, which may differ from what was asked, such as a default account. */
export interface KeptUse {
  readonly name: string;
  readonly service: string;
  readonly site?: string;
  readonly account?: string;
}

/** A kept key as the server may know it: never its value, locator or the provider's loan. */
export type KeptSecret =
  | { readonly name: string; readonly consumer: "pending" | "failed" }
  /** Only `bound` is usable: the consumer holds the key, for `use`. */
  | { readonly name: string; readonly consumer: "bound"; readonly use: KeptUse };

export type SecretKeepRequestState =
  | { readonly state: "pending" }
  | { readonly state: "fulfilled"; readonly kept: KeptSecret }
  /** Declined, cancelled or expired. */
  | { readonly state: "closed" };

export const SecretKeepFailureReason = Schema.Literals([
  /** The provider did not answer; the same call may be retried. */
  "unavailable",
  "name_taken",
  /** Something other than this consumer already reads that key. */
  "name_shared",
  "not_findable",
  "request_closed",
  /** The card already kept or lent another key; only the same answer may be repeated. */
  "request_fulfilled",
  "refused",
  /** The request was opened for another purpose; a retry must ask for the same one. */
  "purpose_mismatch",
  /** The card was opened with another provider, or another setup of it, than is configured now. */
  "keeper_changed",
  /** No configured provider can keep keys, or more than one could and none was chosen. */
  "unsupported",
  /** The provider kept the key, but its consumer could not take it. */
  "consumer_failed",
  /** The consumer had not taken the key when the wait ended; asking again later picks it up. */
  "consumer_pending",
]);
export type SecretKeepFailureReason = typeof SecretKeepFailureReason.Type;

export class SecretKeepError extends Schema.TaggedError<SecretKeepError>()("SecretKeepError", {
  reason: SecretKeepFailureReason,
}) {}

/**
 * Optional. `requestKey` is the server's stable id for one card, so every call is safe to retry:
 * the provider answers a repeated `ask`, `fulfil` or `pick` for it with the same outcome, and
 * refuses an `ask` for it with another purpose (`purpose_mismatch`). `fulfil`, `find` and `pick`
 * for a request it never opened fail with `request_closed`.
 */
export interface SecretProviderKeeping<Config, R> {
  /** `existing` only when `name` is given and a live key matches it and `purpose` exactly. */
  readonly ask: (
    config: Config,
    input: {
      readonly requestKey: string;
      readonly purpose: SecretKeepPurpose;
      readonly name?: string;
    },
  ) => Effect.Effect<
    { readonly existing: KeptSecret } | { readonly pending: true },
    SecretKeepError,
    R
  >;
  readonly fulfil: (
    config: Config,
    input: { readonly requestKey: string; readonly name: string; readonly value: string },
  ) => Effect.Effect<KeptSecret, SecretKeepError, R>;
  /** Names matching what the person typed, among those they let be found. Never values. */
  readonly find: (
    config: Config,
    input: { readonly requestKey: string; readonly query: string },
  ) => Effect.Effect<ReadonlyArray<string>, SecretKeepError, R>;
  readonly pick: (
    config: Config,
    input: { readonly requestKey: string; readonly name: string },
  ) => Effect.Effect<KeptSecret, SecretKeepError, R>;
  readonly status: (
    config: Config,
    input: { readonly requestKey: string },
  ) => Effect.Effect<SecretKeepRequestState, SecretKeepError, R>;
  readonly close: (
    config: Config,
    input: { readonly requestKey: string; readonly outcome: "declined" | "cancelled" },
  ) => Effect.Effect<void, SecretKeepError, R>;
}
