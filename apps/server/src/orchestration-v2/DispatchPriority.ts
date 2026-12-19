import type {
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { DispatchPriority } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isManualRunMessage } from "../scheduledTasks/scheduledTaskFireKey.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";

type Run = Pick<
  OrchestrationV2Run,
  | "id"
  | "threadId"
  | "ordinal"
  | "userMessageId"
  | "requestedAt"
  | "manualContinuationOfRunId"
  | "restartContinuationOfRunId"
  | "usageLimitContinuationOfRunId"
>;
type Message = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "createdAt" | "createdBy" | "scheduledTaskId" | "notification" | "senderThreadId"
> &
  Partial<
    Pick<
      OrchestrationV2ConversationMessage,
      "linkedSender" | "creationSource" | "delegatedCompletion"
    >
  >;
type Thread = Pick<OrchestrationV2AppThread, "id" | "lineage">;

/** The projection reads inheritance needs; `ProjectionStoreV2` provides them. */
export interface DispatchPriorityRecords {
  readonly getThreadRecords: (
    threadId: ThreadId,
    fields: ReadonlyArray<"runs">,
  ) => Effect.Effect<
    { readonly thread: Thread; readonly runs: ReadonlyArray<Run> },
    ProjectionStoreV2Error
  >;
  readonly getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<Run | undefined, ProjectionStoreV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, Message>, ProjectionStoreV2Error>;
}

/** Where a turn's priority comes from: its own start, or the work that started it. */
type DispatchOrigin =
  | { readonly priority: DispatchPriority }
  | { readonly inheritRun: { readonly threadId: ThreadId; readonly runId: RunId } }
  /** The run the thread was on when this one was asked for. */
  | { readonly inheritThread: { readonly threadId: ThreadId; readonly asOf: DateTime.Utc } }
  /** The thread's run before this one, else the parent thread's. */
  | { readonly inheritPrevious: true };

/**
 * A person's prompt, Run now or Continue is high. Schedules, webhooks, workflow steps and
 * watch wakes are normal. Agent-started work, retries and continuations take the priority of
 * what started them. Nothing is low: T3 has no turns that run only on spare capacity.
 */
const dispatchOrigin = (run: Run, message: Message | undefined): DispatchOrigin => {
  if (run.manualContinuationOfRunId !== undefined) return { priority: "high" };
  const continued = run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
  if (continued !== undefined) {
    return { inheritRun: { threadId: run.threadId, runId: continued } };
  }
  if (message === undefined) return { inheritPrevious: true };
  if (message.scheduledTaskId !== undefined) {
    return {
      priority: isManualRunMessage(message.id, message.scheduledTaskId) ? "high" : "normal",
    };
  }
  // The server sends a question's answer as the user, whoever answered it, even an agent.
  if (message.createdBy === "user" && message.creationSource !== "server") {
    return { priority: "high" };
  }
  // Only workflow steps send as the system.
  if (message.createdBy === "system") return { priority: "normal" };
  if (message.notification?.source.kind === "monitor") return { priority: "normal" };
  // A wake or delegated result continues the run whose work produced it.
  const sourceRunId = message.delegatedCompletion?.parentRunId ?? message.notification?.sourceRunId;
  if (sourceRunId !== undefined && sourceRunId !== run.id) {
    return { inheritRun: { threadId: run.threadId, runId: sourceRunId } };
  }
  if (message.senderThreadId !== undefined) {
    return { inheritThread: { threadId: message.senderThreadId, asOf: message.createdAt } };
  }
  // The sender is in another environment, whose runs this one cannot read.
  if (message.linkedSender !== undefined) return { priority: "normal" };
  return { inheritPrevious: true };
};

const MAX_HOPS = 8;

const latestRun = <R extends Run>(runs: ReadonlyArray<R>, include: (run: R) => boolean) =>
  runs.reduce<R | undefined>(
    (latest, candidate) =>
      include(candidate) && (latest === undefined || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    undefined,
  );
const requestedBy = (asOf: DateTime.Utc) => (candidate: Run) =>
  DateTime.isLessThanOrEqualTo(candidate.requestedAt, asOf);

/**
 * Follows inherited origins through earlier runs and sender threads. Unknown origins are normal,
 * so a missing record never raises a turn to high.
 */
export const resolveDispatchPriority = Effect.fn("DispatchPriority.resolve")(
  function* (
    store: DispatchPriorityRecords,
    start: {
      readonly thread: Thread;
      readonly runs: ReadonlyArray<Run>;
      readonly run: Run;
      readonly message: Message | undefined;
    },
  ) {
    let thread: Thread = start.thread;
    let runs = start.runs;
    let run = start.run;
    let message = start.message;
    const visited = new Set<RunId>();
    const loadThread = Effect.fn("DispatchPriority.loadThread")(function* (threadId: ThreadId) {
      const records = yield* store.getThreadRecords(threadId, ["runs"]);
      thread = records.thread;
      runs = records.runs;
    });
    const loadMessage = (target: Run) =>
      store
        .getMessagesById(target.threadId, [target.userMessageId])
        .pipe(Effect.map((messages) => messages.get(target.userMessageId)));

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (visited.has(run.id)) break;
      visited.add(run.id);
      const origin = dispatchOrigin(run, message);
      let next: Run | undefined;
      if ("priority" in origin) return origin.priority;
      if ("inheritRun" in origin) {
        next = yield* store.getRun(origin.inheritRun.threadId, origin.inheritRun.runId);
      } else if ("inheritThread" in origin) {
        const current = run;
        yield* loadThread(origin.inheritThread.threadId);
        // A thread that sends to itself means the runs before this one.
        next = latestRun(
          runs,
          (candidate) =>
            requestedBy(origin.inheritThread.asOf)(candidate) &&
            (candidate.threadId !== current.threadId || candidate.ordinal < current.ordinal),
        );
      } else {
        const ordinal = run.ordinal;
        if (thread.id !== run.threadId) yield* loadThread(run.threadId);
        next = latestRun(runs, (candidate) => candidate.ordinal < ordinal);
        const parentThreadId = thread.lineage.parentThreadId;
        if (next === undefined && parentThreadId !== null) {
          const asOf = run.requestedAt;
          yield* loadThread(parentThreadId);
          next = latestRun(runs, requestedBy(asOf));
        }
      }
      if (next === undefined) break;
      run = next;
      message = yield* loadMessage(next);
    }
    return "normal" as const;
  },
  (effect) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Dispatch priority unresolved; using normal.", { cause }).pipe(
          Effect.as("normal" as const),
        ),
      ),
    ),
);
