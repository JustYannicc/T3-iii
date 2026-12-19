import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { CodexUsageRouteResult } from "../provider/codexUsageRoute.ts";

export const usageLimitTurnKey = (providerSessionId: string, providerTurnId: string) =>
  `${providerSessionId}\u0000${providerTurnId}`;

/** The route one Codex turn was sent with, reported by the adapter when the turn registers. */
export interface CodexTurnRouteReport {
  readonly instanceId: ProviderInstanceId;
  readonly providerSessionId: string;
  readonly providerTurnId: string;
  /** Refused unless the turn's own config route equals the route its thread loaded with. */
  readonly route: CodexUsageRouteResult;
  /**
   * Whether the native thread load the turn ran under is still the thread's load on a live
   * app-server. A reload, unload or app-server exit ends it for good.
   */
  readonly loadIsCurrent: Effect.Effect<boolean>;
}

const MAX_TRACKED_REPORTS = 256;

/** Reports from Codex adapters for iii recovery. The default keeps nothing, so nothing recovers. */
export class CodexTurnRoutes extends Context.Reference<{
  readonly report: (report: CodexTurnRouteReport) => Effect.Effect<void>;
  readonly get: (turnKey: string) => Effect.Effect<CodexTurnRouteReport | undefined>;
  readonly forget: (turnKey: string) => Effect.Effect<void>;
}>("t3/usage/CodexTurnRoutes", {
  defaultValue: () => ({
    report: () => Effect.void,
    get: () => Effect.undefined,
    forget: () => Effect.void,
  }),
}) {}

export const layer = Layer.sync(CodexTurnRoutes, () => {
  const reports = new Map<string, CodexTurnRouteReport>();
  const report = (next: CodexTurnRouteReport) =>
    Effect.sync(() => {
      const key = usageLimitTurnKey(next.providerSessionId, next.providerTurnId);
      // A turn reports once; a second report for the same key is not this turn's evidence.
      if (reports.has(key)) {
        reports.set(key, { ...next, route: { _tag: "Refused", reason: "Reported twice." } });
        return;
      }
      reports.set(key, next);
      for (const oldest of reports.keys()) {
        if (reports.size <= MAX_TRACKED_REPORTS) break;
        reports.delete(oldest);
      }
    });
  const get = (turnKey: string) => Effect.sync(() => reports.get(turnKey));
  const forget = (turnKey: string) => Effect.sync(() => void reports.delete(turnKey));
  return { report, get, forget };
});
