import {
  ClaudeSettings,
  resolveProviderInstanceEnabled,
  type ProviderInstanceEnvironment,
  type ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { CodexUsageRouteEvidence, codexUsageRouteId } from "../provider/codexUsageRoute.ts";
import { resolveClaudeClientBinding } from "../provider/Drivers/ClaudeClientBinding.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { iiiLimitsUrlFor } from "./iiiLimits.ts";
import {
  refused,
  UsageLimitClientBinding,
  type BoundClient,
  type ClientBinding,
} from "./UsageLimitClientBinding.ts";

const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const refusedCredential = (reason: string): Credential => ({ _tag: "Refused", reason });

type Credential =
  | {
      readonly _tag: "Proven";
      readonly limitsUrl: string;
      readonly header: BoundClient["header"];
      readonly key: string;
      readonly routeId?: string;
    }
  | { readonly _tag: "Refused"; readonly reason: string };

/** Proves a bound Claude or Codex instance's client key from its own T3 settings. */
export const layer = Layer.effect(
  UsageLimitClientBinding,
  Effect.gen(function* () {
    const settingsService = yield* Settings.ServerSettingsService;
    const digest = yield* Digest.Digest;
    const secrets = yield* SecretResolver.SecretResolver;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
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

    const claudeCredential = Effect.fn("UsageLimitClientBinding.claudeCredential")(function* (
      config: unknown,
      environment: ResolvedProviderInstanceEnvironment,
      cwd: string | undefined,
    ) {
      const claudeSettings = yield* decodeClaudeSettings(config ?? {}).pipe(Effect.option);
      if (claudeSettings._tag === "None")
        return refusedCredential("Could not read the instance settings.");
      const proof = yield* resolveClaudeClientBinding({
        settings: { ...claudeSettings.value, enabled: true },
        environment,
        hostEnvironment: process.env,
        cwd,
      }).pipe(Effect.provide(context));
      if (proof._tag === "Refused") return refusedCredential(proof.reason);
      const { baseUrl, header, key } = proof.credential;
      const limitsUrl = iiiLimitsUrlFor(baseUrl);
      if (limitsUrl === undefined) {
        return refusedCredential(
          "The instance endpoint must be HTTPS (or HTTP on loopback) without credentials, query or fragment.",
        );
      }
      return { _tag: "Proven", limitsUrl, header, key } satisfies Credential;
    });

    // The route comes from the running instance's last probe, and the key from the instance's
    // own variables, which must be the value Codex reads and the one that instance was built with.
    const codexCredential = Effect.fn("UsageLimitClientBinding.codexCredential")(function* (
      instanceId: ProviderInstanceId,
      environment: ResolvedProviderInstanceEnvironment,
    ) {
      const instance = yield* registry.getInstance(instanceId);
      const evidence =
        instance?.driverKind === "codex" && instance.usageLimitRoute !== undefined
          ? yield* instance.usageLimitRoute
          : undefined;
      if (!(evidence instanceof CodexUsageRouteEvidence)) {
        return refusedCredential("The Codex instance has not proven where it sends requests.");
      }
      if (evidence.route._tag === "Refused") return refusedCredential(evidence.route.reason);
      const { route } = evidence.route;
      const key = environment.find((variable) => variable.name === route.envKey)?.value ?? "";
      const merged = yield* mergeProviderInstanceEnvironment(
        environment,
        yield* HostProcess.Environment,
      );
      if (key.trim() === "" || key !== key.trim() || merged[route.envKey] !== key) {
        return refusedCredential(`${route.envKey} is not one of the instance's own variables.`);
      }
      if (evidence.key === undefined || Redacted.value(evidence.key) !== key) {
        return refusedCredential("The Codex instance has not picked up its current settings yet.");
      }
      return {
        _tag: "Proven",
        limitsUrl: route.limitsUrl,
        header: "authorization",
        key,
        routeId: codexUsageRouteId(route),
      } satisfies Credential;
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
      if (entry.driver !== "claudeAgent" && entry.driver !== "codex") {
        return refused("Only Claude and Codex instances can be bound to an iii limits source.");
      }
      const environment = yield* readEnvironment(entry.environment ?? []);
      if (environment === undefined) {
        return refused("Could not read a secret of the bound provider instance.");
      }
      const credential =
        entry.driver === "codex"
          ? yield* codexCredential(instanceId, environment)
          : yield* claudeCredential(entry.config, environment, options?.cwd);
      if (credential._tag === "Refused") return refused(credential.reason);
      const { limitsUrl, header, key, routeId } = credential;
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
          ...(routeId === undefined ? {} : { routeId }),
        },
      } satisfies ClientBinding;
    });

    return { resolve };
  }),
);
