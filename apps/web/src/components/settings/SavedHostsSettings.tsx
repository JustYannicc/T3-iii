import {
  type ConnectionCatalogEntry,
  connectionRouteAddress,
  directPairingEntry,
} from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Hosts saved here that this client does not connect to, because it controls one host. The user
 * picks one deliberately or forgets it; nothing here connects on its own.
 */
export function SavedHostsSettings() {
  const gt = useGT();
  const m = useMessages();
  const held = useAtomValue(environmentCatalog.heldEntriesValueAtom);
  const bound = useAtomValue(environmentCatalog.hostBindingValueAtom);
  const selectHost = useAtomCommand(environmentCatalog.selectHost, { reportFailure: false });
  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  if (held.size === 0) return null;

  const run = async (
    action: () => Promise<Parameters<typeof isAtomCommandInterrupted>[0]>,
    failureTitle: string,
  ) => {
    setBusy(true);
    const result = await action();
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : undefined,
        }),
      );
    }
  };

  const use = async (entry: ConnectionCatalogEntry) => {
    const environmentId = entry.target.environmentId;
    if (Option.isSome(bound)) {
      const confirmed = await requestConfirmDialog(
        gt`Use ${{ host: entry.target.label }} instead?
This client stops connecting to the host it controls now. That host stays saved here.`,
      );
      if (confirmed !== true) return;
    }
    await run(() => selectHost(environmentId), gt`Could not use this host`);
  };

  const forget = async (entry: ConnectionCatalogEntry) => {
    const confirmed = await requestConfirmDialog(
      gt`Forget ${{ host: entry.target.label }} on this device?
This removes its pairing, credentials, and cached threads here.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const environmentId = entry.target.environmentId;
    await run(() => removeEnvironment(environmentId), gt`Could not forget this host`);
  };

  return (
    <SettingsSection
      id="saved-hosts"
      title={gt`Other saved hosts`}
      description={gt`This client controls one host. These were saved earlier and stay off until you pick one.`}
    >
      {[...held.values()].map((entry) => {
        const environmentId = entry.target.environmentId;
        const pageHost = entry.target._tag === "PrimaryConnectionTarget";
        const direct = pageHost ? entry : directPairingEntry(entry);
        const address =
          direct === undefined || pageHost
            ? null
            : connectionRouteAddress({ target: direct.target, profile: direct.profile });
        return (
          <SettingsRow
            key={environmentId}
            title={entry.target.label}
            description={
              pageHost
                ? gt`The host that serves this page.`
                : direct === undefined
                  ? gt`Saved through T3 Connect or SSH. Pair it again to use it.`
                  : address
            }
            control={
              <div className="flex items-center gap-1">
                {direct === undefined ? null : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void use(entry)}
                  >
                    {gt`Use this host`}
                  </Button>
                )}
                {pageHost ? null : (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy}
                    onClick={() => void forget(entry)}
                  >
                    {gt`Forget`}
                  </Button>
                )}
              </div>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
