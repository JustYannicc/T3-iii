import {
  keptSecretNameDraft,
  secretRequestAnswerInput,
  secretRequestFailureMessage,
  secretRequestInputs,
  type SecretRequestItem,
  type SecretRequestReply,
} from "@t3tools/client-runtime/secret-request";
import {
  editKeptSecretQuery,
  failKeptSecretSearch,
  finishKeptSecretSearch,
  KEPT_SECRET_SEARCH_INITIAL,
  keptSecretSearchPick,
  pickKeptSecret,
  startKeptSecretSearch,
} from "@t3tools/client-runtime/kept-secret-search";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { View, type TextInputInstance } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

// Kept names and searches for them are both capped at this length.
const MAX_NAME_LENGTH = 64;

const PLAIN_TEXT_INPUT = {
  autoCorrect: false,
  autoComplete: "off",
  textContentType: "none",
  importantForAutofill: "no",
  spellCheck: false,
} as const;

/** The body of a pending keep card: type a new key to keep, or lend one the provider already keeps. */
export function KeepSecretRequestFields(props: {
  readonly environmentId: EnvironmentId;
  readonly pasteRef: Ref<(value: string) => boolean>;
  readonly item: SecretRequestItem;
  /** Resolves false when the answer was not accepted. */
  readonly send: (reply: SecretRequestReply) => Promise<boolean>;
  readonly submitting: boolean;
  /** Keep and pick answers, and searching, need the providers-manage scope. */
  readonly canKeep: boolean;
  readonly error: string | null;
  readonly clearError: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const disabled = props.submitting || !props.canKeep;
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthProvidersManageScope);
  const find = useAtomCommand(serverEnvironment.findKeptSecrets, "find kept secrets");
  const [mode, setMode] = useState<"new" | "saved">("new");
  const [name, setName] = useState(() => keptSecretNameDraft(item.keep?.name ?? ""));
  const [value, setValue] = useState("");
  const [searchState, setSearchState] = useState(KEPT_SECRET_SEARCH_INITIAL);
  const [searchError, setSearchError] = useState<string | null>(null);
  const { query } = searchState;
  const searching = searchState.status === "searching";
  const picked = keptSecretSearchPick(searchState);
  // Each search's token; a reply to an older one is dropped.
  const searchRun = useRef(0);
  const nameRef = useRef<TextInputInstance>(null);

  useImperativeHandle(props.pasteRef, () => (pasted) => {
    if (disabled || value !== "") return false;
    setMode("new");
    setValue(pasted);
    props.clearError();
    return true;
  });

  const nameValid = secretRequestAnswerInput(item, { type: "pick", name }) !== null;
  const keep = async (typed: string) => {
    const reply: SecretRequestReply = { type: "keep", name, value: typed };
    if (disabled || secretRequestAnswerInput(item, reply) === null) return;
    // Emptied before the card closes so iOS never offers to save it as a password.
    setValue("");
    if (!(await props.send(reply))) setValue(typed);
  };
  const search = async () => {
    const trimmed = query.trim();
    if (trimmed.length === 0 || searching || disabled) return;
    const run = ++searchRun.current;
    setSearchState((current) => startKeptSecretSearch(current, run));
    setSearchError(null);
    props.clearError();
    const result = await find({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id, query: trimmed },
    });
    if (result._tag === "Success") {
      setSearchState((current) => finishKeptSecretSearch(current, run, result.value.names));
      return;
    }
    setSearchState((current) => failKeptSecretSearch(current, run));
    if (run === searchRun.current && !isAtomCommandInterrupted(result)) {
      setSearchError(secretRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };
  const switchMode = (next: "new" | "saved") => {
    // The masked field unmounts here, and iOS offers to save one that leaves with text in it.
    if (next === "saved") setValue("");
    setMode(next);
    props.clearError();
  };

  return (
    <>
      <View className="flex-row flex-wrap gap-2">
        <Chip
          label={gt({ context: "mode, type a new API key to keep" })`New key`}
          size="small"
          selected={mode === "new"}
          disabled={disabled}
          onPress={() => switchMode("new")}
        />
        <Chip
          label={gt`Use a saved key`}
          size="small"
          selected={mode === "saved"}
          disabled={disabled}
          onPress={() => switchMode("saved")}
        />
      </View>
      {mode === "new" ? (
        <>
          <SecretTextInput
            // Labelled by the card title, like a single-value card.
            accessibilityLabel={item.label}
            placeholder={secretRequestInputs(item, m)[0]?.placeholder ?? ""}
            value={value}
            onChangeText={setValue}
            editable={!disabled}
            returnKeyType={nameValid ? "done" : "next"}
            onSubmitEditing={(typed) => (nameValid ? void keep(typed) : nameRef.current?.focus())}
          />
          <View className="gap-1.5">
            <Text className="font-t3-medium text-sm text-foreground-muted">{gt`Save as`}</Text>
            <TextInput
              ref={nameRef}
              accessibilityLabel={gt`Save as`}
              className="font-mono"
              value={name}
              onChangeText={(next) => setName(keptSecretNameDraft(next))}
              editable={!disabled}
              autoCapitalize="characters"
              maxLength={MAX_NAME_LENGTH}
              returnKeyType="done"
              onSubmitEditing={() => void keep(value)}
              {...PLAIN_TEXT_INPUT}
            />
          </View>
        </>
      ) : (
        <>
          <TextInput
            accessibilityLabel={gt`Search saved keys`}
            placeholder={gt`Search saved keys`}
            className="font-mono"
            value={query}
            onChangeText={(next) => {
              // A search still running for the old query must not report back.
              searchRun.current += 1;
              setSearchState((current) => editKeptSecretQuery(current, next));
              setSearchError(null);
            }}
            editable={!disabled}
            autoCapitalize="characters"
            maxLength={MAX_NAME_LENGTH}
            returnKeyType="search"
            onSubmitEditing={() => void search()}
            {...PLAIN_TEXT_INPUT}
          />
          {searchError !== null ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              className="font-sans text-sm text-danger-foreground"
            >
              {searchError}
            </Text>
          ) : searchState.status !== "found" ? null : searchState.found.length === 0 ? (
            <Text className="font-sans text-sm leading-5 text-foreground-muted">
              {gt`No saved keys match. Only keys you allowed to be found show here.`}
            </Text>
          ) : (
            <View className="overflow-hidden rounded-2xl border border-border">
              {searchState.found.map((candidate, index) => (
                <ListChoiceRow
                  key={candidate}
                  label={candidate}
                  selected={candidate === picked}
                  separated={index > 0}
                  disabled={disabled}
                  onPress={() => setSearchState((current) => pickKeptSecret(current, candidate))}
                />
              ))}
            </View>
          )}
        </>
      )}
      {!props.canKeep && denied ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {gt`Only someone who can manage secret providers here can keep keys.`}
        </Text>
      ) : null}
      {props.error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {props.error}
        </Text>
      ) : null}
      {mode === "new" ? (
        <Button
          label={gt`Keep key`}
          tone="primary"
          fullWidth
          disabled={
            disabled || secretRequestAnswerInput(item, { type: "keep", name, value }) === null
          }
          onPress={() => void keep(value)}
        />
      ) : (
        <Button
          label={gt`Use this key`}
          tone="primary"
          fullWidth
          disabled={disabled || picked === null}
          onPress={() => {
            if (picked !== null) void props.send({ type: "pick", name: picked });
          }}
        />
      )}
    </>
  );
}
