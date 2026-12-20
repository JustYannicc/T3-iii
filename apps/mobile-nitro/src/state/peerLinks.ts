import { useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  type LinkableMachine,
  offersLinkedEnvironments,
} from "@t3tools/client-runtime/link-request";
import {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
} from "@t3tools/client-runtime/state/peerLinks";
import { createPeerPairingCodeCommand } from "@t3tools/client-runtime/state/peerPairingCode";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Result from "effect/Result";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { relayEnvironmentDiscovery } from "./cloud.ts";
import { environmentPresentations } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);
export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

const mintPairingCode = createPeerPairingCodeCommand(connectionAtomRuntime);

const NO_LINKS = Atom.make(AsyncResult.initial<{ readonly links: ReadonlyArray<never> }>());
const NO_PERMISSION = Atom.make(false);

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(
    environmentId === null
      ? NO_PERMISSION
      : threadHandoffEnvironment.start.permissionAtom(environmentId),
  );
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}

/** apps/mobile's useLinkableMachines: the user's other machines, Connect-only ones included. */
export function useLinkableMachines(
  environmentId: EnvironmentId,
  enabled = true,
): ReadonlyArray<LinkableMachine> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const discovery = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const links = useAtomValue(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : NO_LINKS,
  );
  if (!enabled) return [];
  return linkableMachines({
    environments: [...presentations.entries()].map(([id, presentation]) => ({
      ...presentation,
      environmentId: id,
    })),
    threadEnvironmentId: environmentId,
    links: AsyncResult.getOrElse(links, () => null)?.links ?? [],
    connect: discovery.environments,
  });
}

/**
 * A fresh pairing code minted on `environmentId` with this client's session there, for linking
 * with `access`. Fails with `PeerPairingCodeError` when the session may not create one.
 */
export async function mintPairingCodeOn(
  environmentId: EnvironmentId,
  access: AuthMcpClientAccess,
): Promise<Result.Result<string, unknown>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mintPairingCode,
    { environmentId, input: access },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? Result.succeed(result.value)
    : Result.fail(squashAtomCommandFailure(result));
}
