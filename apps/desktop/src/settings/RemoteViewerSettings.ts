// This fork's desktop only views one remote host, so settings that would run a backend, WSL or a
// listener always read as off. Saved values stay on disk for other installs sharing this T3 home.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopAppSettings from "./DesktopAppSettings.ts";

export const lockLocalExecution = (
  settings: DesktopAppSettings.DesktopSettings,
): DesktopAppSettings.DesktopSettings => ({
  ...settings,
  localEnvironmentEnabled: false,
  serverExposureMode: "local-only",
  tailscaleServeEnabled: false,
  wslBackendEnabled: false,
  wslOnly: false,
});

const lockChange = <E>(change: Effect.Effect<DesktopAppSettings.DesktopSettingsChange, E>) =>
  Effect.map(change, ({ settings, changed }) => ({
    settings: lockLocalExecution(settings),
    changed,
  }));

export const make = Effect.gen(function* () {
  const inner = yield* DesktopAppSettings.make;
  const get = Effect.map(inner.get, lockLocalExecution);
  const unchanged = Effect.map(get, (settings) => ({ settings, changed: false }));

  return DesktopAppSettings.DesktopAppSettings.of({
    get,
    load: Effect.map(inner.load, lockLocalExecution),
    setCustomFrontend: Effect.fn("RemoteViewerSettings.setCustomFrontend")(function (frontend) {
      return lockChange(inner.setCustomFrontend(frontend));
    }),
    setMainWindowBounds: Effect.fn("RemoteViewerSettings.setMainWindowBounds")(
      function (bounds, isMaximized) {
        return lockChange(inner.setMainWindowBounds(bounds, isMaximized));
      },
    ),
    setUpdateChannel: Effect.fn("RemoteViewerSettings.setUpdateChannel")(function (channel) {
      return lockChange(inner.setUpdateChannel(channel));
    }),
    setWslDistro: Effect.fn("RemoteViewerSettings.setWslDistro")(function (distro) {
      return lockChange(inner.setWslDistro(distro));
    }),
    setLocalEnvironmentEnabled: Effect.fn("RemoteViewerSettings.setLocalEnvironmentEnabled")(
      () => unchanged,
    ),
    setServerExposureMode: Effect.fn("RemoteViewerSettings.setServerExposureMode")(() => unchanged),
    setTailscaleServe: Effect.fn("RemoteViewerSettings.setTailscaleServe")(() => unchanged),
    setWslBackendEnabled: Effect.fn("RemoteViewerSettings.setWslBackendEnabled")(() => unchanged),
    setWslOnly: Effect.fn("RemoteViewerSettings.setWslOnly")(() => unchanged),
    applyWslWindowsFallback: unchanged,
    applyWslWindowsFallbackInMemory: unchanged,
  });
});

export const layer = Layer.effect(DesktopAppSettings.DesktopAppSettings, make);
