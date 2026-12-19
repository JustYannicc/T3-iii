import {
  ClaudeSettings,
  resolveProviderInstanceEnabled,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { resolveClaudeClientBinding } from "../provider/Drivers/ClaudeClientBinding.ts";
import * as Settings from "../serverSettings.ts";
import { iiiLimitsUrlFor } from "./iiiLimits.ts";
import { refused, UsageLimitClientBinding, type ClientBinding } from "./UsageLimitClientBinding.ts";

const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);

/** Proves a bound instance's client key from its own T3 settings; Claude only so far. */
export const layer = Layer.effect(
  UsageLimitClientBinding,
  Effect.gen(function* () {
    const settingsService = yield* Settings.ServerSettingsService;
    const digest = yield* Digest.Digest;
    const secrets = yield* SecretResolver.SecretResolver;
    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof resolveClaudeClientBinding>>>();

    const readEnvironment = Effect.fn("UsageLimitClientBinding.readEnvironment")(function* (
      variables: ProviderInstanceEnvironment,
    ) {
      const references = variables.flatMap((variable) =>
        typeof variable.value === "string" ? [] : [variable.value],
      );
      const values = references.length === 0 ? [] : yield* secrets.read(references);
      let index = 0;
      const environment: Array<ResolvedProviderInstanceEnvironment[number]> = [];
      for (const variable of variables) {
        if (typeof variable.value === "string") {
          environment.push({ ...variable, value: variable.value });
          continue;
        }
        const value = values[index++];
        // An unreadable secret must not let an inherited credential stand in for it.
        if (value === undefined || value.trim() === "") return undefined;
        environment.push({ ...variable, value, sensitive: true });
      }
      return environment;
    });

    const resolve = Effect.fn("UsageLimitClientBinding.resolve")(function* (
      instanceId: ProviderInstanceId,
      options?: { readonly cwd?: string | undefined },
    ) {
      const settings = yield* settingsService.getSettings.pipe(Effect.option);
      if (settings._tag === "None") return refused("Could not read settings.");
      const entry = settings.value.providerInstances[instanceId];
      if (!entry) return refused("The bound provider instance has no explicit configuration.");
      if (!resolveProviderInstanceEnabled(entry)) {
        return refused("The bound provider instance is turned off.");
      }
      if (entry.driver !== "claudeAgent") {
        return refused("Only Claude instances can be bound to an iii limits source so far.");
      }
      const environment = yield* readEnvironment(entry.environment ?? []);
      if (environment === undefined) {
        return refused("Could not read a secret of the bound provider instance.");
      }
      const claudeSettings = yield* decodeClaudeSettings(entry.config ?? {}).pipe(Effect.option);
      if (claudeSettings._tag === "None") return refused("Could not read the instance settings.");
      const proof = yield* resolveClaudeClientBinding({
        settings: { ...claudeSettings.value, enabled: true },
        environment,
        hostEnvironment: process.env,
        cwd: options?.cwd,
      }).pipe(Effect.provide(context));
      if (proof._tag === "Refused") return refused(proof.reason);
      const { baseUrl, header, key } = proof.credential;
      const limitsUrl = iiiLimitsUrlFor(baseUrl);
      if (limitsUrl === undefined) {
        return refused(
          "The instance endpoint must be HTTPS (or HTTP on loopback) without credentials, query or fragment.",
        );
      }
      const fingerprint = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${limitsUrl}\u0000${header}\u0000${key}`),
      );
      return {
        _tag: "Bound",
        client: {
          driver: entry.driver,
          limitsUrl,
          header,
          key: Redacted.make(key),
          fingerprint,
        },
      } satisfies ClientBinding;
    });

    return { resolve };
  }),
);
