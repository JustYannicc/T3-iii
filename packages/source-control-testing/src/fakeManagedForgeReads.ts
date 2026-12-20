import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  ManagedForgeReadError,
  type ManagedForgeReadFunction,
  type ManagedForgeReads,
} from "@t3tools/source-control-core/server/managedForgeReads";

type Answer = (input: Readonly<Record<string, unknown>>) => unknown;

const isReadError = Schema.is(ManagedForgeReadError);

/**
 * A stand-in for iii that answers by function id and records every call it was sent. An answer
 * that is a `ManagedForgeReadError` fails the read; a function with no answer dies.
 */
export function fakeManagedForgeReads(answers: Partial<Record<ManagedForgeReadFunction, Answer>>): {
  readonly reads: ManagedForgeReads;
  readonly calls: ReadonlyArray<{
    readonly functionId: ManagedForgeReadFunction;
    readonly input: Readonly<Record<string, unknown>>;
  }>;
} {
  const calls: Array<{
    functionId: ManagedForgeReadFunction;
    input: Readonly<Record<string, unknown>>;
  }> = [];
  return {
    calls,
    reads: {
      call: (functionId, input) => {
        calls.push({ functionId, input });
        const answer = answers[functionId];
        if (answer === undefined) return Effect.die(`unexpected call to ${functionId}`);
        const value = answer(input);
        return isReadError(value) ? Effect.fail(value) : Effect.succeed(value);
      },
    },
  };
}

export const readError = (
  functionId: ManagedForgeReadFunction,
  reason: ManagedForgeReadError["reason"],
) => new ManagedForgeReadError({ functionId, reason });
