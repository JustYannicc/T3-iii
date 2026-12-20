import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import * as Cause from "effect/Cause";
import { Atom, AsyncResult } from "effect/reactivity";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, unknown>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { EnvironmentId } from "@t3tools/contracts";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
}

const sshCard = () => page.getByRole("button", { name: /^SSH/ });

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("offers no SSH pairing, even in the desktop app", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
    await expect.element(sshCard()).not.toBeInTheDocument();
  });

  it("replaces the host this client controls only after the user confirms", async () => {
    using _bridge = setup();
    mocks.connectPairing.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ConnectionBlockedError({
            reason: "configuration",
            failureCause: "host_binding_conflict",
            detail: "This device controls Studio.",
          }),
        ),
      ),
    );
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.fill(page.getByPlaceholder("backend.example.com"), "other.example.test");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    const dialog = page.getByRole("dialog");
    await userEvent.click(dialog.getByRole("button", { name: "Add environment" }));
    await expect.element(dialog.getByText("This device controls Studio.")).toBeInTheDocument();
    expect(mocks.connectPairing.mock.calls[0]![0]).not.toHaveProperty("replaceHost");

    await userEvent.click(dialog.getByRole("button", { name: "Replace host" }));
    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledTimes(2));
    expect(mocks.connectPairing.mock.calls[1]![0]).toMatchObject({ replaceHost: true });
  });
});
