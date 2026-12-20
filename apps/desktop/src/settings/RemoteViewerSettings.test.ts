import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "./DesktopAppSettings.ts";
import * as RemoteViewerSettings from "./RemoteViewerSettings.ts";

const withRemoteViewerSettings = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    R | DesktopAppSettings.DesktopAppSettings | DesktopEnvironment.DesktopEnvironment
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-remote-viewer-settings-test-",
    });
    const environment = DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: baseDir,
      platform: "darwin",
      processArch: "x64",
      appVersion: "0.0.17",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          DesktopConfig.layerTest({ T3CODE_HOME: baseDir }),
        ),
      ),
    );
    return yield* effect.pipe(
      Effect.provide(
        RemoteViewerSettings.layer.pipe(
          Layer.provideMerge(environment),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

const assertLocked = (settings: DesktopAppSettings.DesktopSettings) => {
  assert.isFalse(settings.localEnvironmentEnabled);
  assert.equal(settings.serverExposureMode, "local-only");
  assert.isFalse(settings.tailscaleServeEnabled);
  assert.isFalse(settings.wslBackendEnabled);
  assert.isFalse(settings.wslOnly);
};

describe("RemoteViewerSettings", () => {
  it.effect("reads saved local execution as off and keeps it saved for other installs", () =>
    withRemoteViewerSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.desktopSettingsPath,
          `${JSON.stringify({
            localEnvironmentEnabled: true,
            serverExposureMode: "network-accessible",
            tailscaleServeEnabled: true,
            wslBackendEnabled: true,
            wslOnly: true,
          })}\n`,
        );

        assertLocked(yield* settings.load);
        assertLocked(yield* settings.get);
        const saved = yield* settings.setMainWindowBounds(
          { x: 10, y: 20, width: 800, height: 600 },
          false,
        );
        assert.isTrue(saved.changed);
        assertLocked(saved.settings);

        const persisted = JSON.parse(
          yield* fileSystem.readFileString(environment.desktopSettingsPath),
        );
        assert.equal(persisted.serverExposureMode, "network-accessible");
        assert.isTrue(persisted.tailscaleServeEnabled);
        assert.isTrue(persisted.wslBackendEnabled);
        assert.isTrue(persisted.wslOnly);
      }),
    ),
  );

  it.effect("ignores attempts to turn local execution on from a fresh install", () =>
    withRemoteViewerSettings(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        assertLocked(yield* settings.load);

        const attempts = [
          yield* settings.setLocalEnvironmentEnabled(true),
          yield* settings.setServerExposureMode("network-accessible"),
          yield* settings.setTailscaleServe({ enabled: true, port: Option.some(8443) }),
          yield* settings.setWslBackendEnabled(true),
          yield* settings.setWslOnly(true),
          yield* settings.applyWslWindowsFallback,
        ];
        for (const attempt of attempts) {
          assert.isFalse(attempt.changed);
          assertLocked(attempt.settings);
        }

        assertLocked(yield* settings.get);
        assert.isFalse(yield* fileSystem.exists(environment.desktopSettingsPath));
      }),
    ),
  );
});
