/**
 * SingleHost - T3-iii runs one host that every client reaches over a direct, authenticated
 * connection. It never runs T3 Connect or links other environments, whatever a policy or stored
 * state says, and leaves that state as it was.
 *
 * @module singleHost
 */
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export const SingleHost = Context.Reference<boolean>("t3/policy/SingleHost", {
  defaultValue: () => true,
});

/** Test-only: the stock T3 Connect and linked-environment behaviour, for the tests that cover it. */
export const layerStockForTests = Layer.succeed(SingleHost, false);
