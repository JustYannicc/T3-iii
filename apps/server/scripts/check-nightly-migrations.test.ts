import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { migrationManifest } from "../src/persistence/Migrations.ts";
import { migrationWarning, readNightlyHistory } from "./check-nightly-migrations.ts";

const nightly = [
  [177, "ProviderAutoUpdateReleases"],
  [178, "ScheduledTaskCreatedFrom"],
] as const;

it("warns when the fork is behind and allows a fork that includes the full nightly history", () => {
  assert.include(migrationWarning(nightly.slice(0, 1), nightly), "Behind nightly");
  assert.isUndefined(migrationWarning(nightly, nightly));
  assert.isUndefined(migrationWarning(nightly, nightly.slice(0, 1)));
});

it("warns about different names even when the newest migration matches", () => {
  const fork = [[177, "OtherLayout"], nightly[1]] as const;
  assert.include(migrationWarning(fork, nightly), "Incompatible history");
});

it.effect("reads the complete registered history and refuses an unrecognized entry", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const source = yield* fs.readFileString(
      path.resolve(import.meta.dirname, "../src/persistence/Migrations.ts"),
    );
    assert.deepEqual(readNightlyHistory(source), migrationManifest);
    assert.isUndefined(
      readNightlyHistory(source.replace("] as const;", "unknownMigration,] as const;")),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
