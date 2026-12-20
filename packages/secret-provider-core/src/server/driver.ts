import type { SecretProviderKind } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { ChildProcessSpawner } from "effect/process";

import type { SecretProviderDefinition } from "../shared/definition.ts";
import { SecretKeepError, type SecretProviderKeeping } from "./keeping.ts";

/** What the server gives every driver. A driver builds anything else it needs itself. */
export type SecretProviderDriverServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom;

export interface SecretProviderDriver {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition;
  /**
   * Values in input order; `undefined` marks a reference that could not be read. `config` has
   * decoded with the definition's `configSchema` and every reference passed its `isReference`.
   */
  readonly read: (
    config: unknown,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  /** Only providers that can keep keys for their own consumers have it. */
  readonly keep?: SecretProviderKeeping<unknown, SecretProviderDriverServices>;
}

export const defineSecretProviderDriver = <Config>(driver: {
  readonly kind: SecretProviderKind;
  readonly definition: SecretProviderDefinition<Config>;
  readonly read: (
    config: Config,
    references: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>, never, SecretProviderDriverServices>;
  readonly keep?: SecretProviderKeeping<Config, SecretProviderDriverServices>;
}): SecretProviderDriver => {
  const isConfig = Schema.is(driver.definition.configSchema);
  const { keep } = driver;
  const withConfig =
    <I, A>(
      call: (
        config: Config,
        input: I,
      ) => Effect.Effect<A, SecretKeepError, SecretProviderDriverServices>,
    ) =>
    (config: unknown, input: I) =>
      isConfig(config) ? call(config, input) : new SecretKeepError({ reason: "unavailable" });
  return {
    kind: driver.kind,
    definition: driver.definition,
    read: (config, references) =>
      isConfig(config)
        ? driver.read(config, references)
        : Effect.succeed(references.map(() => undefined)),
    ...(keep === undefined
      ? {}
      : {
          keep: {
            ask: withConfig(keep.ask),
            fulfil: withConfig(keep.fulfil),
            find: withConfig(keep.find),
            pick: withConfig(keep.pick),
            status: withConfig(keep.status),
            close: withConfig(keep.close),
          },
        }),
  };
};
