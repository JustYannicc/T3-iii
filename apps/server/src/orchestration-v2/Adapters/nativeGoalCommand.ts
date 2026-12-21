import type { OrchestrationV2GoalCommand, ProviderDriverKind } from "@t3tools/contracts";

export function nativeGoalCommand(
  driver: ProviderDriverKind | undefined,
  command: OrchestrationV2GoalCommand | null,
): OrchestrationV2GoalCommand | null {
  if (driver === undefined) return null;
  // Codex has no edit command. Treat it as show before deciding whether to interrupt a turn.
  return driver === "codex" && command?.type === "set" && /^edit\s/iu.test(command.objective)
    ? { type: "show" }
    : command;
}
