import { Link } from "@tanstack/react-router";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { APP_DISPLAY_NAME } from "~/branding";
import { isElectron } from "../env";
import { Button } from "./ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "./ui/empty";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** Home screen for a client that has not paired with its host. */
export function HostedEmptyState() {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {APP_DISPLAY_NAME}
            </span>
          </div>
        </WorkspacePageHeader>

        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Not connected to a host</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Your agents run on one host. Pair this app with it to view and control them.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <ol className="w-full space-y-4 text-left">
              <SetupStep number={1}>
                <T>
                  On the host, create a pairing link in Settings → Sharing & access, or run{" "}
                  <code className="font-mono">t3 pair</code>.
                </T>
              </SetupStep>
              <SetupStep number={2}>
                <Button render={<Link to="/settings/connections" />} size="sm">
                  <T>Add pairing link</T>
                </Button>
              </SetupStep>
            </ol>
          </EmptyContent>
        </Empty>
      </div>
    </SidebarInset>
  );
}

function SetupStep({
  number,
  children,
}: {
  readonly number: number;
  readonly children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span className="w-2 shrink-0 pt-1 text-muted-foreground">{number}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}
