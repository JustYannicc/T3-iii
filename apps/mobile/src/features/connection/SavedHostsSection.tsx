import { useAtomValue } from "@effect/atom-react";
import { directPairingEntry } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import * as Option from "effect/Option";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Hosts saved on this device that it does not control. Nothing here connects until the user picks
 * one, so a device with several old hosts never guesses which one is theirs.
 */
export function SavedHostsSection(props: { readonly className?: string }) {
  const gt = useGT();
  const held = useAtomValue(environmentCatalog.heldEntriesValueAtom);
  const bound = useAtomValue(environmentCatalog.hostBindingValueAtom);
  const boundLabel = useAtomValue(environmentCatalog.catalogValueAtom, (catalog) =>
    Option.match(bound, {
      onNone: () => null,
      onSome: (environmentId) => catalog.entries.get(environmentId)?.target.label ?? null,
    }),
  );
  const switchToHost = useAtomCommand(environmentCatalog.selectHost, "use saved host");
  const forget = useAtomCommand(environmentCatalog.remove, "forget saved host");
  if (held.size === 0) return null;

  const choose = (environmentId: EnvironmentId, label: string, usable: boolean) => {
    const forgetChoice = {
      text: gt`Forget`,
      style: "destructive" as const,
      onPress: () => void forget(environmentId),
    };
    const useChoice = {
      text: boundLabel === null ? gt`Use this host` : gt`Use instead of ${{ name: boundLabel }}`,
      onPress: () => void switchToHost(environmentId),
    };
    void Dialog.choose(label, [...(usable ? [useChoice] : []), forgetChoice]);
  };

  return (
    <View collapsable={false} className={props.className ?? "mt-5"}>
      <ListSection
        title={gt`Saved hosts`}
        footer={gt`This device controls one host. These saved hosts stay off until you choose one.`}
      >
        {[...held.values()].map((entry) => {
          const usable = directPairingEntry(entry) !== undefined;
          const label = entry.target.label;
          return (
            <ListRow
              key={entry.target.environmentId}
              icon="desktopcomputer"
              label={label}
              description={usable ? gt`Paired directly` : gt`Pair again to use this host`}
              onPress={() => choose(entry.target.environmentId, label, usable)}
            />
          );
        })}
      </ListSection>
    </View>
  );
}
