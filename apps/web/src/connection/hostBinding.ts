import {
  ConnectionHostPolicy,
  HOST_BINDING_KEY,
  makeHostBindingStore,
} from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// Storage can be blocked; the message is all the binding store reports.
const fromStorage = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

/** This fork's web and desktop clients view and control exactly one host. */
export const layer = Layer.sync(ConnectionHostPolicy, () => ({
  _tag: "SingleHost" as const,
  binding: makeHostBindingStore({
    get: fromStorage(() => window.localStorage.getItem(HOST_BINDING_KEY)),
    set: (value) => fromStorage(() => window.localStorage.setItem(HOST_BINDING_KEY, value)),
    remove: fromStorage(() => window.localStorage.removeItem(HOST_BINDING_KEY)),
  }),
}));
