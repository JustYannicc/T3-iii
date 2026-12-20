import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import { makeHostBindingStore } from "./singleHost.ts";

function memoryStore(initial: string | null) {
  let value = initial;
  return {
    read: () => value,
    store: makeHostBindingStore<never>({
      get: Effect.sync(() => value),
      set: (next) =>
        Effect.sync(() => {
          value = next;
        }),
      remove: Effect.sync(() => {
        value = null;
      }),
    }),
  };
}

describe("makeHostBindingStore", () => {
  it.effect("an unreadable record fails instead of reading as nothing bound", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* memoryStore(null).store.load)).toBe(true);

      const exit = yield* Effect.exit(memoryStore("not json").store.load);
      expect(Exit.isFailure(exit)).toBe(true);

      const { store, read } = memoryStore(null);
      const environmentId = EnvironmentId.make("env-host");
      yield* store.save(Option.some(environmentId));
      expect(JSON.parse(read()!)).toEqual({ environmentId });
      expect(Option.getOrNull(yield* store.load)).toBe(environmentId);
      yield* store.save(Option.none());
      expect(read()).toBeNull();
    }),
  );
});
