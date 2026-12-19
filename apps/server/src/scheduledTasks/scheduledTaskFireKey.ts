import type { MessageId, ScheduledTaskId } from "@t3tools/contracts";

/** `manual` is a person's Run now; `agent` is a run an agent asked for through T3's tools. */
export type DirectRunTrigger = "scheduled" | "manual" | "webhook" | "agent";

const MESSAGE_PREFIX = "scheduled-task-message:";

export const directRunFireKey = (
  taskId: ScheduledTaskId,
  startedAtMs: number,
  trigger: DirectRunTrigger,
) => `${taskId}:${startedAtMs}:${trigger}`;

export const scheduledTaskMessageId = (fireKey: string) => `${MESSAGE_PREFIX}${fireKey}`;

/** Whether a scheduled task's message is a run a person started with Run now. */
export const isManualRunMessage = (messageId: MessageId, taskId: ScheduledTaskId) => {
  const prefix = `${MESSAGE_PREFIX}${taskId}:`;
  return messageId.startsWith(prefix) && /^\d+:manual$/.test(messageId.slice(prefix.length));
};
