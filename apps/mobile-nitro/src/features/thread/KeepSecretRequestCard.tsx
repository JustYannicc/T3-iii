import {
  keptSecretNameDraft,
  secretRequestAnswerInput,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestKeepTarget,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  type SecretRequestItem,
  type SecretRequestReply,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId, KeptSecretName } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  serverEnvironment,
  useEnvironmentScope,
  useEnvironmentScopeDenied,
} from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, promptSecret } from "../../ui/uikit.ts";
import {
  Card,
  Chip,
  RequestError,
  RequestField,
  RequestNote,
  RequestTitle,
} from "./RequestCards.tsx";

const answerOptions = { reportFailure: false, reportDefect: false } as const;
const isKeptSecretName = Schema.is(KeptSecretName);
const MAX_FOUND = 20;
const MAX_QUERY = 64;
const limitQuery = (text: string) => text.slice(0, MAX_QUERY);

/** Answers a secret card. Resolves true once the server took the answer. */
export function useSecretRequestAnswer(environmentId: EnvironmentId, item: SecretRequestItem) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A tap can land while a native alert or an answer is still open; this guard is synchronous.
  const inFlight = useRef(false);
  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null) return false;
    setSubmitting(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.answerSecretRequest,
      { environmentId, input },
      // The failure cause holds the request; keep it out of the console.
      answerOptions,
    );
    setSubmitting(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), mNow));
    }
    return false;
  };
  const guarded = async (run: () => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      await run();
    } finally {
      inFlight.current = false;
    }
  };
  return { submitting, error, setError, send, guarded };
}

export function SecretRequestLinkButton(props: { readonly item: SecretRequestItem }) {
  const theme = useTheme();
  const m = useMessages();
  const link = secretRequestLink(props.item);
  if (link === null) return null;
  return (
    <View layout={{ gap: 6 }}>
      <Button
        label={m(msg`Open ${{ host: link.host }}`)}
        tone="secondary"
        fullWidth
        onPress={() => openUrl(link.href)}
      />
      {/* A link found in the reason is already shown there. */}
      {props.item.url !== undefined ? (
        <Text fontSize={12} color={theme.muted}>
          {props.item.url}
        </Text>
      ) : null}
    </View>
  );
}

/** The privacy line (tap for the full note) and Decline. */
export function SecretRequestFooter(props: {
  readonly item: SecretRequestItem;
  readonly disabled: boolean;
  readonly onDecline: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const privacyLabel = secretRequestPrivacyLabel(props.item, m);
  const privacyNote = secretRequestPrivacyNote(props.item, m);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View layout={{ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="checkmark.shield" size={13} color={theme.iconSubtle} />
        <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
          {privacyLabel}
        </Text>
        <MenuOverlay
          items={[]}
          onSelect={() => {}}
          accessibilityTitle={privacyLabel}
          onPress={() => alert(props.item.label, privacyNote)}
        />
      </View>
      <Button
        label={m(msg({ context: "verb, refuses the secret request" })`Decline`)}
        tone="text"
        compact
        disabled={props.disabled}
        onPress={props.onDecline}
      />
    </View>
  );
}

/**
 * A keep card: the provider keeps a new key for the service, or lends one already kept. As on
 * the typed card, the value goes through a native secure alert and never enters React state.
 */
export function PendingKeepSecretRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly keep: NonNullable<SecretRequestItem["keep"]>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, item, keep } = props;
  // The server takes keep and pick answers, and searches, only with this scope.
  const canKeep = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const cannotKeep = useEnvironmentScopeDenied(environmentId, AuthProvidersManageScope);
  const answer = useSecretRequestAnswer(environmentId, item);
  const [mode, setMode] = useState<"new" | "saved">("new");
  const [name, setName] = useState(() => keptSecretNameDraft(keep.name ?? ""));
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<ReadonlyArray<KeptSecretName> | null>(null);
  const [picked, setPicked] = useState<KeptSecretName | null>(null);
  const [searching, setSearching] = useState(false);
  const busy = answer.submitting || searching;
  const disabled = busy || !canKeep;

  const keepKey = () =>
    answer.guarded(async () => {
      if (!isKeptSecretName(name)) return;
      const [input] = secretRequestInputs(item, mNow);
      const value = await promptSecret({
        title: item.label,
        message: secretRequestPrivacyNote(item, mNow),
        placeholder: input?.placeholder ?? item.label,
        confirmText: mNow(msg("Keep key")),
      });
      if (value === undefined) return;
      await answer.send({ type: "keep", name, value });
    });
  const search = () =>
    answer.guarded(async () => {
      const text = query.trim();
      if (text.length === 0) return;
      setSearching(true);
      answer.setError(null);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.findKeptSecrets,
        { environmentId, input: { threadId: item.threadId, turnItemId: item.id, query: text } },
        answerOptions,
      );
      setSearching(false);
      if (result._tag === "Success") {
        setFound(result.value.names.slice(0, MAX_FOUND));
        setPicked(null);
      } else if (!isAtomCommandInterrupted(result)) {
        answer.setError(secretRequestFailureMessage(squashAtomCommandFailure(result), mNow));
      }
    });
  const usePicked = () =>
    answer.guarded(async () => {
      if (picked !== null) await answer.send({ type: "pick", name: picked });
    });
  const switchMode = (next: "new" | "saved") => {
    setMode(next);
    answer.setError(null);
  };

  return (
    <Card>
      <RequestTitle title={item.label} detail={item.reason} singleLine />
      <Text fontSize={12} color={theme.muted} numberOfLines={2}>
        {secretRequestKeepTarget(keep)}
      </Text>
      <SecretRequestLinkButton item={item} />
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Chip
          label={m(msg("New key"))}
          selected={mode === "new"}
          disabled={disabled}
          onPress={() => switchMode("new")}
        />
        <Chip
          label={m(msg("Use a saved key"))}
          selected={mode === "saved"}
          disabled={disabled}
          onPress={() => switchMode("saved")}
        />
      </View>
      {mode === "new" ? (
        <View key="new" layout={{ gap: 6 }}>
          <Text fontSize={12} color={theme.muted}>
            {m(msg({ context: "label, the name a kept key is saved under" })`Save as`)}
          </Text>
          <RequestField
            placeholder={m(msg({ context: "placeholder, a kept key's name" })`Name`)}
            defaultValue={name}
            editable={!disabled}
            transform={keptSecretNameDraft}
            onChange={(text) => {
              setName(text);
              answer.setError(null);
            }}
          />
        </View>
      ) : (
        <View key="saved" layout={{ gap: 8 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <View layout={{ flex: 1 }}>
              <RequestField
                placeholder={m(msg("Search saved keys"))}
                defaultValue={query}
                editable={!disabled}
                transform={limitQuery}
                onChange={(text) => {
                  setQuery(text);
                  answer.setError(null);
                }}
              />
            </View>
            <Button
              label={m(msg({ context: "verb, button" })`Search`)}
              icon="magnifyingglass"
              tone="secondary"
              disabled={disabled || query.trim().length === 0}
              onPress={() => void search()}
            />
          </View>
          {found === null ? null : found.length === 0 ? (
            <RequestNote>
              {m(msg("No saved keys match. Only keys you allowed to be found show here."))}
            </RequestNote>
          ) : (
            <View
              layout={{ borderWidth: 1, paddingTop: 4, paddingBottom: 4 }}
              style={{
                background: theme.inputBackground,
                cornerRadius: 16,
                borderColor: theme.inputBorder,
              }}
            >
              {found.map((candidate) => (
                <Pressable
                  key={candidate}
                  disabled={disabled}
                  onPress={() => setPicked(candidate)}
                  layout={{
                    minHeight: 44,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingLeft: 14,
                    paddingRight: 14,
                  }}
                >
                  <Text
                    fontSize={14}
                    fontWeight={candidate === picked ? "medium" : undefined}
                    color={theme.foreground}
                    numberOfLines={1}
                    layout={{ flex: 1 }}
                  >
                    {candidate}
                  </Text>
                  {candidate === picked ? (
                    <Icon name="checkmark" size={16} color={theme.primaryText} />
                  ) : null}
                </Pressable>
              ))}
            </View>
          )}
        </View>
      )}
      {answer.error !== null ? (
        <RequestError message={answer.error} />
      ) : cannotKeep ? (
        <RequestNote>
          {m(msg("Only someone who can manage secret providers here can keep keys."))}
        </RequestNote>
      ) : null}
      {mode === "new" ? (
        <Button
          label={m(msg("Keep key"))}
          icon="lock"
          tone="primary"
          fullWidth
          disabled={disabled || !isKeptSecretName(name)}
          onPress={() => void keepKey()}
        />
      ) : (
        <Button
          label={m(msg("Use this key"))}
          tone="primary"
          fullWidth
          disabled={disabled || picked === null}
          onPress={() => void usePicked()}
        />
      )}
      <SecretRequestFooter
        item={item}
        disabled={busy}
        onDecline={() => void answer.guarded(() => answer.send({ type: "decline" }))}
      />
    </Card>
  );
}
