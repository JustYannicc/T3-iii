import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { resolveClaudeClientBinding } from "./ClaudeClientBinding.ts";

const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const variable = (name: string, value: string) => ({ name, value, sensitive: true });
const doorEnvironment = [
  variable("ANTHROPIC_BASE_URL", "https://door.example"),
  variable("ANTHROPIC_AUTH_TOKEN", "client-key-a"),
];

interface Case {
  readonly name: string;
  readonly environment?: ReadonlyArray<ReturnType<typeof variable>>;
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  readonly userSettings?: unknown;
  readonly projectSettings?: unknown;
  readonly launchArgs?: (directory: string) => string;
  readonly refused: boolean;
}

const prove = (testCase: Case) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-binding-" });
    const home = path.join(directory, "claude-home");
    const project = path.join(directory, "project");
    yield* fs.makeDirectory(path.join(project, ".claude"), { recursive: true });
    yield* fs.makeDirectory(home, { recursive: true });
    if (testCase.userSettings !== undefined) {
      yield* fs.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify(testCase.userSettings),
      );
    }
    if (testCase.projectSettings !== undefined) {
      yield* fs.writeFileString(
        path.join(project, ".claude", "settings.local.json"),
        JSON.stringify(testCase.projectSettings),
      );
    }
    const settings = yield* decodeClaudeSettings({
      homePath: home,
      launchArgs: testCase.launchArgs?.(directory) ?? "",
    });
    const result = yield* resolveClaudeClientBinding({
      settings,
      environment: testCase.environment ?? doorEnvironment,
      hostEnvironment: testCase.hostEnvironment ?? {},
      cwd: project,
    }).pipe(
      // Windows without ProgramFiles has no managed settings, so only the temp files are read.
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.HomeDirectory, directory),
    );
    return result;
  });

it.layer(NodeServices.layer)("resolveClaudeClientBinding", (it) => {
  it.effect("binds the instance's own key and endpoint", () =>
    Effect.gen(function* () {
      expect(yield* prove({ name: "own", refused: false })).toEqual({
        _tag: "Bound",
        credential: {
          baseUrl: "https://door.example",
          header: "authorization",
          key: "client-key-a",
        },
      });
      const apiKey = yield* prove({
        name: "api key",
        environment: [
          variable("ANTHROPIC_BASE_URL", "https://door.example"),
          variable("ANTHROPIC_API_KEY", "client-key-b"),
        ],
        // The same values repeated in a settings file still prove the binding.
        userSettings: { env: { ANTHROPIC_BASE_URL: "https://door.example" } },
        refused: false,
      });
      expect(apiKey).toMatchObject({ credential: { header: "x-api-key", key: "client-key-b" } });
      // The dispatch priority opt-in labels requests without moving them, so it may stay.
      const priority = yield* prove({
        name: "priority",
        environment: [
          ...doorEnvironment,
          variable("ANTHROPIC_CUSTOM_HEADERS", "x-signalbox-priority: Normal"),
        ],
        refused: false,
      });
      expect(priority).toMatchObject({ _tag: "Bound", credential: { key: "client-key-a" } });
    }),
  );

  describe("refuses", () => {
    const cases: ReadonlyArray<Case> = [
      {
        name: "a key only inherited from the host",
        environment: [variable("ANTHROPIC_BASE_URL", "https://door.example")],
        hostEnvironment: { ANTHROPIC_AUTH_TOKEN: "host-key" },
        refused: true,
      },
      {
        name: "two keys, one inherited",
        hostEnvironment: { ANTHROPIC_API_KEY: "host-key" },
        refused: true,
      },
      {
        name: "an inherited provider switch",
        hostEnvironment: { CLAUDE_CODE_USE_BEDROCK: "1" },
        refused: true,
      },
      {
        name: "an inherited priority header",
        hostEnvironment: { ANTHROPIC_CUSTOM_HEADERS: "X-Signalbox-Priority: normal" },
        refused: true,
      },
      ...[
        "X-Signalbox-Priority: normal\nX-Other: 1",
        "X-Signalbox-Priority: normal\nX-Signalbox-Priority: normal",
        "X-Signalbox-Priority: low",
        "Authorization: Bearer other-key",
      ].map((headers) => ({
        name: `instance headers ${JSON.stringify(headers)}`,
        environment: [...doorEnvironment, variable("ANTHROPIC_CUSTOM_HEADERS", headers)],
        refused: true,
      })),
      {
        name: "a priority header from a settings file",
        environment: [
          ...doorEnvironment,
          variable("ANTHROPIC_CUSTOM_HEADERS", "X-Signalbox-Priority: normal"),
        ],
        userSettings: { env: { ANTHROPIC_CUSTOM_HEADERS: "X-Signalbox-Priority: normal" } },
        refused: true,
      },
      {
        name: "a user settings file that replaces the key",
        userSettings: { env: { ANTHROPIC_AUTH_TOKEN: "other-key" } },
        refused: true,
      },
      { name: "a key helper", userSettings: { apiKeyHelper: "/bin/echo key" }, refused: true },
      {
        name: "project settings that move the endpoint",
        projectSettings: { env: { ANTHROPIC_BASE_URL: "https://elsewhere.example" } },
        refused: true,
      },
      {
        name: "an inline --settings that replaces the endpoint",
        launchArgs: () =>
          `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://elsewhere.example" } })}'`,
        refused: true,
      },
      {
        name: "a project-relative --settings file",
        launchArgs: () => "--settings ./claude.json",
        refused: true,
      },
      {
        name: "an unreadable absolute --settings file",
        launchArgs: (directory) => `--settings ${directory}/missing.json`,
        refused: true,
      },
      {
        name: "an endpoint that is not one of the instance's own variables",
        environment: [variable("ANTHROPIC_AUTH_TOKEN", "client-key-a")],
        hostEnvironment: { ANTHROPIC_BASE_URL: "https://door.example" },
        refused: true,
      },
    ];
    it.effect.each(cases)("$name", (testCase) =>
      Effect.gen(function* () {
        expect((yield* prove(testCase))._tag).toBe("Refused");
      }),
    );
  });
});
