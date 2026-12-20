import type { McpStartupFailure, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";

import type { McpProviderSessionConfig } from "./mcpSession.ts";

export type StartupFailure = McpStartupFailure & { readonly instanceId: ProviderInstanceId };

export type StartupStatus = Pick<McpStartupFailure, "canDisable" | "signIn">;

/** One thread's latest failed start of a server; `live` while its current session made it. */
export interface StartupReport {
  readonly threadId: ThreadId;
  readonly status: StartupStatus;
  readonly live: boolean;
}

/**
 * Threads that share an instance and server share one failure, so each thread's report is kept:
 * one thread's success or a failure without sign-in can't erase another's unresolved sign-in.
 */
export interface StartupEntry {
  readonly failure: StartupFailure;
  /** Oldest first. */
  readonly reports: ReadonlyArray<StartupReport>;
}

export interface StartupState {
  readonly entries: ReadonlyArray<StartupEntry>;
  readonly view: ReadonlyArray<StartupFailure>;
}

export type StartupKey = Pick<StartupFailure, "instanceId" | "name" | "definedBy" | "projectId">;

/**
 * Keeps every live report, but of the stale ones only the newest and the newest with a sign-in:
 * closed threads' reports stay bounded. A stale sign-in past those is no longer offered, and a
 * pruned thread's late success no longer settles the stale ones left.
 */
export const boundStaleReports = (
  reports: ReadonlyArray<StartupReport>,
): ReadonlyArray<StartupReport> => {
  const newest = reports.findLast((report) => !report.live);
  const newestSignIn = reports.findLast((report) => !report.live && report.status.signIn);
  return reports.filter((report) => report.live || report === newest || report === newestSignIn);
};

export const summarizeStartup = (
  key: StartupKey,
  reports: ReadonlyArray<StartupReport>,
  previous: StartupFailure | undefined,
): StartupFailure => {
  const latest = reports.at(-1)!.status;
  const signIn =
    reports.findLast((report) => report.live && report.status.signIn)?.status.signIn ??
    reports.findLast((report) => report.status.signIn)?.status.signIn;
  const unchanged =
    previous !== undefined &&
    previous.canDisable === latest.canDisable &&
    previous.signIn?.threadId === signIn?.threadId &&
    previous.signIn?.providerThreadId === signIn?.providerThreadId;
  if (unchanged) return previous;
  const { instanceId, name, definedBy, projectId } = key;
  return {
    instanceId,
    name,
    definedBy,
    projectId,
    canDisable: latest.canDisable,
    ...(signIn ? { signIn } : {}),
  };
};

export const withStartupEntries = (
  current: StartupState,
  entries: ReadonlyArray<StartupEntry>,
): StartupState => {
  const view = entries.map((entry) => entry.failure);
  const sameView =
    view.length === current.view.length && view.every((failure, i) => failure === current.view[i]);
  return { entries, view: sameView ? current.view : view };
};

export const startupScope = (session: McpProviderSessionConfig | undefined, name: string) => {
  const supplied = session?.tools?.servers.some((server) => server.name === name);
  const definedBy: StartupFailure["definedBy"] = !supplied
    ? "agent"
    : session?.mcpProject?.servers.has(name)
      ? "project"
      : "settings";
  const projectId = definedBy === "settings" ? null : (session?.mcpProject?.id ?? null);
  return { definedBy, projectId };
};

/** Whether the thread's current session is the one a failure under this key came from. */
export const sessionStandsBehind = (
  session: McpProviderSessionConfig | undefined,
  key: StartupKey,
) => {
  if (session === undefined || session.providerInstanceId !== key.instanceId) return false;
  const scope = startupScope(session, key.name);
  return scope.definedBy === key.definedBy && scope.projectId === key.projectId;
};

/** Marks a thread's reports its current session no longer stands behind as no longer live. */
export const demoteStartupReports = (
  current: StartupState,
  threadId: ThreadId,
  session: McpProviderSessionConfig | undefined,
): Option.Option<StartupState> => {
  const stale = (entry: StartupEntry) =>
    !sessionStandsBehind(session, entry.failure) &&
    entry.reports.some((report) => report.live && report.threadId === threadId);
  if (!current.entries.some(stale)) return Option.none();
  return Option.some(
    withStartupEntries(
      current,
      current.entries.map((entry) => {
        if (!stale(entry)) return entry;
        const reports = boundStaleReports(
          entry.reports.map((report) =>
            report.threadId === threadId ? { ...report, live: false } : report,
          ),
        );
        return { reports, failure: summarizeStartup(entry.failure, reports, entry.failure) };
      }),
    ),
  );
};
