import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { BearerConnectionCredential, BearerConnectionProfile } from "../src/connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "../src/connection/model.ts";
import { ConnectionHostPolicy, type HostBindingStore } from "../src/connection/singleHost.ts";
import { ConnectionPersistenceError } from "../src/platform/persistence.ts";
import type { InMemoryStorage } from "../testkit/FakePlatform.ts";
import type { ClientStoryState, HostRef } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

/** Survives client restarts, like the platform's own storage. */
function makeBindingStore() {
  let bound = Option.none<EnvironmentId>();
  const store: HostBindingStore = {
    load: Effect.sync(() => bound),
    save: (next) =>
      Effect.sync(() => {
        bound = next;
      }),
  };
  return {
    store,
    current: () => bound,
    layer: Layer.succeed(ConnectionHostPolicy, { _tag: "SingleHost", binding: store }),
  };
}

const define = (id: string, label: string) =>
  Story.Host.define(id, { label, httpBaseUrl: `https://${id}.example.test` });

/** A saved route as an older multi-host client left it. */
function seedBearer(
  storage: InMemoryStorage,
  ref: HostRef,
  flags: Partial<Pick<BearerConnectionProfile, "learned" | "authorization" | "pairedOver">> = {},
) {
  const connectionId = `bearer:${ref.environmentId}:${new URL(ref.options.httpBaseUrl).origin}`;
  const label = ref.options.label ?? ref.environmentId;
  storage.targetsByEnv.set(ref.environmentId, [
    new BearerConnectionTarget({ environmentId: ref.environmentId, label, connectionId }),
  ]);
  storage.profiles.set(
    connectionId,
    new BearerConnectionProfile({
      connectionId,
      environmentId: ref.environmentId,
      label,
      httpBaseUrl: ref.options.httpBaseUrl,
      wsBaseUrl: ref.options.httpBaseUrl.replace("https:", "wss:"),
      ...flags,
    }),
  );
  storage.credentials.set(connectionId, new BearerConnectionCredential({ token: "saved-token" }));
}

const expectView = (expected: {
  readonly visible: ReadonlyArray<HostRef>;
  readonly held: ReadonlyArray<HostRef>;
  readonly bound: HostRef | null;
}) =>
  Story.do(
    `visible=[${expected.visible.map((ref) => ref.environmentId).join(",")}] bound=${expected.bound?.environmentId ?? "none"}`,
    (state) =>
      Effect.gen(function* () {
        const registry = state.registry();
        const ids = (refs: ReadonlyArray<HostRef>) => refs.map((ref) => ref.environmentId).sort();
        expect([...(yield* SubscriptionRef.get(registry.entries)).keys()].sort()).toEqual(
          ids(expected.visible),
        );
        expect([...(yield* SubscriptionRef.get(registry.heldEntries)).keys()].sort()).toEqual(
          ids(expected.held),
        );
        expect(Option.getOrNull(yield* SubscriptionRef.get(registry.hostBinding))).toBe(
          expected.bound?.environmentId ?? null,
        );
      }),
  );

const expectUntouched = (refs: ReadonlyArray<HostRef>) =>
  Story.do(`no traffic to ${refs.map((ref) => ref.environmentId).join(",")}`, (state) => {
    for (const ref of refs) {
      const host = state.host(ref);
      expect(host.httpRequests).toHaveLength(0);
      expect(host.sockets).toHaveLength(0);
    }
  });

const expectBlocked = <A, E extends { readonly _tag: string }>(
  label: string,
  effect: (state: ClientStoryState) => Effect.Effect<A, E>,
  match: Record<string, unknown>,
) =>
  Story.do(label, (state) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(effect(state));
      expect(Exit.isFailure(exit)).toBe(true);
      const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
      expect(reason?._tag === "Fail" ? reason.error : reason).toMatchObject(match);
    }),
  );

describe("Spec: Single-host clients", () => {
  it.effect("binds the first paired host and replaces it only on request", () => {
    const studio = define("env-studio", "Studio");
    const other = define("env-other", "Other");
    const binding = makeBindingStore();
    return Story.make({
      name: "single-host-pair-replace",
      hosts: [studio, other],
      extraLayer: binding.layer,
    })(
      expectView({ visible: [], held: [], bound: null }),
      Story.Client.pair(studio),
      Story.Client.awaitConnected(studio),
      expectView({ visible: [studio], held: [], bound: studio }),

      // A different host is refused before its one-time code is spent.
      expectBlocked(
        "pairing another host without replacing is refused",
        (state) =>
          state.onboarding().registerPairing({ host: other.options.httpBaseUrl, pairingCode: "c" }),
        { _tag: "ConnectionBlockedError", failureCause: "host_binding_conflict" },
      ),
      Story.do("other host's code stays unspent", (state) => {
        expect(
          state.host(other).httpRequests.filter((r) => r.pathname === "/oauth/token"),
        ).toHaveLength(0);
      }),
      Story.Client.expectConnected(studio),

      // Deliberate replacement: the old host stops and stays recoverable.
      Story.do("replace the bound host", (state) =>
        state
          .onboarding()
          .registerPairing({ host: other.options.httpBaseUrl, pairingCode: "c", replaceHost: true })
          .pipe(Effect.asVoid),
      ),
      Story.Client.awaitConnected(other),
      expectView({ visible: [other], held: [studio], bound: other }),
      Story.do("old host keeps its saved route and credential", (state) => {
        expect(state.storage.targetsByEnv.has(studio.environmentId)).toBe(true);
        expect(state.storage.credentials.size).toBe(2);
        expect(state.host(studio).sockets.every((socket) => socket.readyState === 3)).toBe(true);
      }),
      expectBlocked(
        "a held host cannot be switched on",
        (state) => state.registry().setEnabled(studio.environmentId, true),
        { _tag: "EnvironmentNotRegisteredError" },
      ),

      // Disconnects reconnect the same host, and the binding survives a restart.
      Story.Client.reconnect(other, { minGeneration: 2 }),
      Story.Client.restart(),
      Story.Client.awaitConnected(other),
      expectView({ visible: [other], held: [studio], bound: other }),

      // Removing the bound host unbinds without picking the remaining one.
      Story.Client.remove(other),
      expectView({ visible: [], held: [studio], bound: null }),
      Story.do("binding store cleared", () => {
        expect(Option.isNone(binding.current())).toBe(true);
      }),
      Story.do("explicitly use the held host", (state) =>
        state.registry().selectHost(studio.environmentId),
      ),
      Story.Client.awaitConnected(studio),
      expectView({ visible: [studio], held: [], bound: studio }),
    );
  });

  it.effect("never connects or promotes saved hosts from a multi-host client", () => {
    const direct = define("env-direct", "Direct");
    const second = define("env-second", "Second");
    const relay = define("env-relay", "Relay");
    const pairedOver = define("env-paired-over", "Paired over Connect");
    const learned = define("env-learned", "Learned");
    const account = define("env-account", "Account route");
    const binding = makeBindingStore();
    return Story.make({
      name: "single-host-legacy-catalog",
      hosts: [direct, second, relay, pairedOver, learned, account],
      extraLayer: binding.layer,
      seedStorage: (storage) => {
        seedBearer(storage, direct);
        seedBearer(storage, second);
        storage.targetsByEnv.set(relay.environmentId, [
          new RelayConnectionTarget({ environmentId: relay.environmentId, label: "Relay" }),
        ]);
        seedBearer(storage, pairedOver, { pairedOver: "t3-connect" });
        seedBearer(storage, learned, { learned: true });
        seedBearer(storage, account, { authorization: "t3-connect" });
      },
    })(
      Story.settle(),
      expectView({
        visible: [],
        held: [direct, second, relay, pairedOver, learned, account],
        bound: null,
      }),
      expectUntouched([direct, second, relay, pairedOver, learned, account]),
      ...[relay, pairedOver, learned, account].map((ref) =>
        expectBlocked(
          `${ref.environmentId} cannot be used without pairing it again`,
          (state) => state.registry().selectHost(ref.environmentId),
          { _tag: "ConnectionBlockedError", reason: "configuration" },
        ),
      ),
      expectView({
        visible: [],
        held: [direct, second, relay, pairedOver, learned, account],
        bound: null,
      }),
      Story.do("choose one saved direct host", (state) =>
        state.registry().selectHost(direct.environmentId),
      ),
      Story.Client.awaitConnected(direct),
      expectUntouched([second, relay, pairedOver, learned, account]),
      Story.do("held routes stay saved", (state) => {
        expect(state.storage.targetsByEnv.size).toBe(6);
      }),
    );
  });

  it.effect("connects the bound host only over routes it paired directly", () => {
    const alias = "https://env-mixed-alias.example.test";
    const mixed = Story.Host.define("env-mixed", {
      label: "Mixed",
      httpBaseUrl: "https://env-mixed.example.test",
      aliasOrigins: [alias],
    });
    const binding = makeBindingStore();
    return Story.make({
      name: "single-host-direct-routes-only",
      hosts: [mixed],
      extraLayer: binding.layer,
      seedStorage: (storage) => {
        seedBearer(storage, mixed);
        const learnedId = `learned:${mixed.environmentId}:${alias}`;
        storage.targetsByEnv.get(mixed.environmentId)!.push(
          new BearerConnectionTarget({
            environmentId: mixed.environmentId,
            label: "Mixed",
            connectionId: learnedId,
          }),
        );
        storage.profiles.set(
          learnedId,
          new BearerConnectionProfile({
            connectionId: learnedId,
            environmentId: mixed.environmentId,
            label: "Mixed",
            httpBaseUrl: `${alias}/`,
            wsBaseUrl: alias.replace("https:", "wss:"),
            learned: true,
          }),
        );
      },
    })(
      Story.do("use the saved host", (state) => state.registry().selectHost(mixed.environmentId)),
      Story.Client.awaitConnected(mixed),
      Story.do("the learned address is never dialed", (state) => {
        const host = state.host(mixed);
        const aliasWs = alias.replace("https:", "wss:");
        expect(host.httpRequests.filter((r) => r.url.startsWith(alias))).toHaveLength(0);
        expect(host.sockets.filter((socket) => socket.url.startsWith(aliasWs))).toHaveLength(0);
      }),
      Story.do("reorder the listed routes without naming the hidden one", (state) =>
        Effect.gen(function* () {
          const listed = (yield* SubscriptionRef.get(state.registry().entries)).get(
            mixed.environmentId,
          );
          expect(listed?.alternateRoutes).toBeUndefined();
          yield* state
            .registry()
            .reorderRoutes(mixed.environmentId, [
              `bearer:${mixed.environmentId}:${mixed.options.httpBaseUrl}`,
            ]);
        }),
      ),
      expectBlocked(
        "a reorder that leaves out a listed route is still refused",
        (state) => state.registry().reorderRoutes(mixed.environmentId, []),
        { _tag: "ConnectionBlockedError", reason: "configuration" },
      ),
      Story.do("both routes stay saved", (state) => {
        expect(state.storage.targetsByEnv.get(mixed.environmentId)).toHaveLength(2);
      }),
    );
  });

  it.effect("binds the page's own host only when nothing else is bound", () => {
    const page = define("env-page", "Page host");
    const paired = define("env-paired", "Paired");
    const binding = makeBindingStore();
    return Story.make({
      name: "single-host-same-origin",
      hosts: [page, paired],
      extraLayer: binding.layer,
    })(
      Story.Client.setPlatformPrimary(page),
      Story.Client.awaitConnected(page),
      expectView({ visible: [page], held: [], bound: page }),
      expectBlocked(
        "pairing another host from the host's own page needs a replacement",
        (state) =>
          state
            .onboarding()
            .registerPairing({ host: paired.options.httpBaseUrl, pairingCode: "c" }),
        { failureCause: "host_binding_conflict" },
      ),
      Story.do("paired host's code stays unspent", (state) => {
        expect(state.host(paired).httpRequests.map((r) => r.pathname)).not.toContain(
          "/oauth/token",
        );
        expect(state.host(paired).sockets).toHaveLength(0);
      }),
    );
  });

  it.effect("holds the page's own host while a paired host is bound", () => {
    const page = define("env-page", "Page host");
    const paired = define("env-paired", "Paired");
    const binding = makeBindingStore();
    return Story.make({
      name: "single-host-page-host-held",
      hosts: [page, paired],
      extraLayer: binding.layer,
    })(
      Story.Client.pair(paired),
      Story.Client.awaitConnected(paired),
      Story.Client.setPlatformPrimary(page),
      Story.settle(),
      expectView({ visible: [paired], held: [page], bound: paired }),
      expectUntouched([page]),
      expectBlocked(
        "pairing the page's own host is refused before its code is spent",
        (state) =>
          state.onboarding().registerPairing({
            host: page.options.httpBaseUrl,
            pairingCode: "c",
            replaceHost: true,
          }),
        { _tag: "ConnectionBlockedError", reason: "configuration" },
      ),
      Story.do("page host's code stays unspent", (state) => {
        expect(state.host(page).httpRequests.map((r) => r.pathname)).not.toContain("/oauth/token");
      }),
      Story.do("pick the page's own host", (state) =>
        state.registry().selectHost(page.environmentId),
      ),
      Story.Client.awaitConnected(page),
      expectView({ visible: [page], held: [paired], bound: page }),
    );
  });

  it.effect("an unreadable binding connects nothing, not even the page's own host", () => {
    const page = define("env-page", "Page host");
    const direct = define("env-direct", "Direct");
    const unreadable: HostBindingStore = {
      load: Effect.fail(
        new ConnectionPersistenceError({ operation: "list-targets", message: "unreadable" }),
      ),
      save: () => Effect.void,
    };
    return Story.make({
      name: "single-host-unreadable-binding",
      hosts: [page, direct],
      extraLayer: Layer.succeed(ConnectionHostPolicy, { _tag: "SingleHost", binding: unreadable }),
      seedStorage: (storage) => seedBearer(storage, direct),
    })(
      Story.Client.setPlatformPrimary(page),
      Story.settle(),
      expectView({ visible: [], held: [direct, page], bound: null }),
      expectUntouched([page, direct]),
    );
  });
});
