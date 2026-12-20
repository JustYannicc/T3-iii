import { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ConnectionPersistenceError } from "../platform/persistence.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import { connectionRoutes, entryWithRoutes } from "./routes.ts";

/** Where a platform keeps the one host its client controls. */
export interface HostBindingStore {
  readonly load: Effect.Effect<Option.Option<EnvironmentId>, ConnectionPersistenceError>;
  readonly save: (
    environmentId: Option.Option<EnvironmentId>,
  ) => Effect.Effect<void, ConnectionPersistenceError>;
}

/** Where every client keeps the bound host. Native launch code reads this key and shape too. */
export const HOST_BINDING_KEY = "t3code.host-binding.v1";

const StoredHostBinding = Schema.fromJsonString(Schema.Struct({ environmentId: EnvironmentId }));
const decodeStoredHostBinding = Schema.decodeUnknownOption(StoredHostBinding);
const encodeStoredHostBinding = Schema.encodeSync(StoredHostBinding);

/** A binding store over a platform's string storage for `HOST_BINDING_KEY`. */
export function makeHostBindingStore<E>(storage: {
  readonly get: Effect.Effect<string | null, E>;
  readonly set: (value: string) => Effect.Effect<void, E>;
  readonly remove: Effect.Effect<void, E>;
}): HostBindingStore {
  const failure = (operation: "list-targets" | "register-connection") => (cause: E | string) =>
    new ConnectionPersistenceError({
      operation,
      message: `Could not ${operation === "list-targets" ? "read" : "save"} the bound host: ${String(cause)}`,
    });
  return {
    load: storage.get.pipe(
      Effect.mapError(failure("list-targets")),
      Effect.flatMap((raw) => {
        if (raw === null) return Effect.succeedNone;
        const decoded = decodeStoredHostBinding(raw);
        // A record this build cannot read must not look like "nothing bound".
        return Option.isNone(decoded)
          ? Effect.fail(failure("list-targets")("unreadable record"))
          : Effect.succeedSome(decoded.value.environmentId);
      }),
    ),
    save: (environmentId) =>
      (Option.isNone(environmentId)
        ? storage.remove
        : storage.set(encodeStoredHostBinding({ environmentId: environmentId.value }))
      ).pipe(Effect.mapError(failure("register-connection"))),
  };
}

export type HostPolicy =
  | { readonly _tag: "MultiHost" }
  | { readonly _tag: "SingleHost"; readonly binding: HostBindingStore };

/**
 * `SingleHost` connects one bound host over routes the user paired directly. Every other saved
 * host stays in storage, held off, until the user deliberately picks or re-pairs it.
 */
export class ConnectionHostPolicy extends Context.Reference<HostPolicy>(
  "@t3tools/client-runtime/connection/singleHost/ConnectionHostPolicy",
  { defaultValue: () => ({ _tag: "MultiHost" }) },
) {}

/**
 * A route this device paired with the host itself. Routes signed in or paired through a T3 Connect
 * account, routes the host reported about itself, relay routes, and SSH launches are not.
 */
export function isDirectPairingRoute(route: ConnectionRoute): boolean {
  if (route.target._tag !== "BearerConnectionTarget") return false;
  const profile = Option.getOrNull(route.profile);
  return (
    profile?._tag === "BearerConnectionProfile" &&
    profile.learned === undefined &&
    profile.authorization === undefined &&
    profile.pairedOver === undefined
  );
}

export function directPairingRoutes(entry: ConnectionCatalogEntry): ReadonlyArray<ConnectionRoute> {
  return connectionRoutes(entry).filter(isDirectPairingRoute);
}

/** The entry narrowed to its direct-pairing routes, or undefined when it has none. */
export function directPairingEntry(
  entry: ConnectionCatalogEntry,
): ConnectionCatalogEntry | undefined {
  const routes = directPairingRoutes(entry);
  if (routes.length === 0) return undefined;
  return routes.length === connectionRoutes(entry).length ? entry : entryWithRoutes(entry, routes);
}

export type SingleHostSelection =
  | { readonly _tag: "Bound"; readonly environmentId: EnvironmentId }
  /** Nothing is bound. `recoverable` lists saved hosts the user may pick; none is picked for them. */
  | { readonly _tag: "Unbound"; readonly recoverable: ReadonlyArray<EnvironmentId> }
  /** The bound host is not saved here, or has no route this policy may use. */
  | { readonly _tag: "BoundMissing"; readonly environmentId: EnvironmentId };

export function singleHostSelection(input: {
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly bound: Option.Option<EnvironmentId>;
  readonly platformEnvironmentIds?: ReadonlySet<EnvironmentId>;
}): SingleHostSelection {
  const usable = (environmentId: EnvironmentId) => {
    const entry = input.entries.get(environmentId);
    if (entry === undefined) return false;
    return (
      input.platformEnvironmentIds?.has(environmentId) === true ||
      directPairingEntry(entry) !== undefined
    );
  };
  if (Option.isSome(input.bound)) {
    const environmentId = input.bound.value;
    return usable(environmentId)
      ? { _tag: "Bound", environmentId }
      : { _tag: "BoundMissing", environmentId };
  }
  return { _tag: "Unbound", recoverable: [...input.entries.keys()].filter(usable) };
}
