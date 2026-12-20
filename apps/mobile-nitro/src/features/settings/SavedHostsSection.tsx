import { useAtomValue } from "@effect/atom-react";
import { directPairingEntry } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { type AlertAction, showAlert } from "../../ui/uikit.ts";

async function chooseSavedHost(
  environmentId: EnvironmentId,
  label: string,
  usable: boolean,
  boundLabel: string | null,
): Promise<void> {
  const use: AlertAction = {
    title:
      boundLabel === null
        ? mNow(msg("Use this host"))
        : mNow(msg`Use instead of ${{ name: boundLabel }}`),
  };
  const forget: AlertAction = { title: mNow(msg("Forget")), style: "destructive" };
  const actions: ReadonlyArray<AlertAction> = [
    { title: mNow(msg("Cancel")), style: "cancel" },
    ...(usable ? [use] : []),
    forget,
  ];
  const picked = actions[await showAlert(label, "", actions)];
  if (picked === use) {
    await runAtomCommand(appAtomRegistry, environmentCatalog.selectHost, environmentId);
  } else if (picked === forget) {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId);
  }
}

/**
 * Hosts saved on this device that it does not control. Nothing here connects until the user picks
 * one, so a device with several old hosts never guesses which one is theirs.
 */
export function SavedHostsSection() {
  const m = useMessages();
  const held = useAtomValue(environmentCatalog.heldEntriesValueAtom);
  const bound = useAtomValue(environmentCatalog.hostBindingValueAtom);
  const boundLabel = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) =>
    Option.match(bound, {
      onNone: () => null,
      onSome: (environmentId) => catalog.entries.get(environmentId)?.target.label ?? null,
    }),
  );
  if (held.size === 0) return null;
  return (
    <GroupedSection
      title={m(msg("Saved hosts"))}
      footer={m(
        msg("This device controls one host. These saved hosts stay off until you choose one."),
      )}
    >
      {[...held.values()].map((entry) => {
        const usable = directPairingEntry(entry) !== undefined;
        const { environmentId, label } = entry.target;
        return (
          <GroupedRow
            key={environmentId}
            icon="desktopcomputer"
            title={label}
            subtitle={usable ? m(msg("Paired directly")) : m(msg("Pair again to use this host"))}
            onPress={() => void chooseSavedHost(environmentId, label, usable, boundLabel)}
          />
        );
      })}
    </GroupedSection>
  );
}
