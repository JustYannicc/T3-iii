import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";

/** A client credential proven to belong to one provider instance, and where it may be sent. */
export interface BoundClient {
  readonly driver: ProviderDriverKind;
  readonly limitsUrl: string;
  readonly header: "authorization" | "x-api-key";
  readonly key: Redacted.Redacted<string>;
  /** Changes with the key, its header or the limits URL; never leaves the server. */
  readonly fingerprint: string;
  /** Codex only: the route the key was proven for, from `codexUsageRouteId`. */
  readonly routeId?: string;
}

export type ClientBinding =
  | { readonly _tag: "Bound"; readonly client: BoundClient }
  | { readonly _tag: "Refused"; readonly reason: string };

export const refused = (reason: string): ClientBinding => ({ _tag: "Refused", reason });

export class UsageLimitClientBinding extends Context.Reference<{
  readonly resolve: (
    instanceId: ProviderInstanceId,
    options?: { readonly cwd?: string | undefined },
  ) => Effect.Effect<ClientBinding>;
}>("t3/usage/UsageLimitClientBinding", {
  defaultValue: () => ({
    resolve: () => Effect.succeed(refused("No provider instance can be bound here.")),
  }),
}) {}
