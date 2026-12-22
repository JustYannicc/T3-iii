#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { migrationManifest } from "../src/persistence/Migrations.ts";

type History = ReadonlyArray<readonly [number, string]>;

class MigrationCheckError extends Schema.TaggedError<MigrationCheckError>()("MigrationCheckError", {
  message: Schema.String,
}) {}

// Read data only. Never import a file from the upstream ref, or accept a partial manifest.
export function readNightlyHistory(source: string): History | undefined {
  const table = /const migrationEntries = \[([\s\S]*?)\] as const;/.exec(source)?.[1];
  if (!table) return undefined;
  const entry = /\[\s*(\d+),\s*"([^"]+)",\s*\(\) => import\("\.\/Migrations\/\w+\.ts"\),?\s*\],/g;
  const rows = table.replace(/^\s*\/\/.*$/gm, "");
  if (rows.replace(entry, "").trim()) return undefined;
  const history = Array.from(
    rows.matchAll(entry),
    (match) => [Number(match[1]), match[2]!] as const,
  );
  return history.length > 0 && history.every(([id], i) => id > (history[i - 1]?.[0] ?? 0))
    ? history
    : undefined;
}

export function migrationWarning(fork: History, nightly: History): string | undefined {
  for (const [i, [id, name]] of nightly.entries()) {
    const local = fork[i];
    if (!local) return `Behind nightly. First missing migration is ${id}_${name}.`;
    if (local[0] !== id || local[1] !== name) {
      return `Incompatible history. Fork has ${local.join("_")} where nightly has ${id}_${name}.`;
    }
  }
  return undefined;
}

const checkNightly = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const refs = yield* spawner.string(
    ChildProcess.make("git", [
      "ls-remote",
      "--tags",
      "--refs",
      "upstream",
      "refs/tags/*-nightly.*",
    ]),
  );
  const versions = new Intl.Collator("en", { numeric: true });
  const latest = Array.from(
    refs.matchAll(
      /^([a-f0-9]{40})\s+refs\/tags\/(?:nightly-)?(v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)$/gm,
    ),
    ([, sha, tag]) => ({ sha, tag: tag! }),
  ).sort((a, b) => versions.compare(b.tag, a.tag))[0];
  if (!latest)
    return yield* new MigrationCheckError({
      message: "Cannot determine the newest upstream nightly.",
    });
  const source = yield* spawner.string(
    ChildProcess.make("git", ["show", `${latest.sha}:apps/server/src/persistence/Migrations.ts`]),
  );
  const nightly = readNightlyHistory(source);
  if (!nightly)
    return yield* new MigrationCheckError({
      message: `Cannot read ${latest.tag} migration history. Fetch upstream main and check the manifest format.`,
    });
  yield* Console.log(
    `Fork through ${migrationManifest.at(-1)?.join("_")}. ${latest.tag} (${latest.sha}) through ${nightly.at(-1)?.join("_")}.`,
  );
  const warning = migrationWarning(migrationManifest, nightly);
  if (warning) return yield* new MigrationCheckError({ message: warning });
  yield* Console.log("The fork includes the nightly migration history.");
});

if (import.meta.main) {
  Command.run(
    Command.make("check-nightly-migrations", {}, () => checkNightly),
    { version: "0.0.0" },
  ).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
