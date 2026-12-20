import { pipe } from "effect/Function";
import {
  keptSecretNameDraft,
  secretRequestAnswerInput,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestKeepTarget,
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
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  SecretInputPrefix,
  SecretRequestAlert,
  SecretRequestBody,
  SecretRequestField,
  SecretRequestFrame,
  SecretRequestHeader,
  SecretRequestReason,
  useSecretRequestPasteTarget,
} from "./SecretRequestParts";

const MAX_QUERY_LENGTH = 64;

type Mode = "new" | "saved";

/** A keep card: the person's secret provider keeps the key for the named service, or lends one it already has. */
export function KeptSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly keep: NonNullable<SecretRequestItem["keep"]>;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const answerOptions = {
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  };
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    ...answerOptions,
  });
  const findKept = useAtomCommand(serverEnvironment.findKeptSecrets, {
    label: "find kept secrets",
    ...answerOptions,
  });
  // The server takes keep and pick answers only with this scope.
  const canKeep = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // Only once the host says so, so the note never flashes while scopes load.
  const keepDenied = useEnvironmentScopeDenied(props.environmentId, AuthProvidersManageScope);
  const [mode, setMode] = useState<Mode>("new");
  const [name, setName] = useState(props.keep.name ?? "");
  const [value, setValue] = useState("");
  const [searchState, setSearchState] = useState(KEPT_SECRET_SEARCH_INITIAL);
  const { query } = searchState;
  const searching = searchState.status === "searching";
  const picked = keptSecretSearchPick(searchState);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  // Each search's token; a reply to an older one is dropped.
  const searchRun = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const input = secretRequestInputs(item, messages)[0];
  const nameId = `${formId}-name`;
  const valueId = `${formId}-value`;
  const searchId = `${formId}-search`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const locked = !canKeep || submitting;
  // A pick answer checks only the name.
  const nameValid = secretRequestAnswerInput(item, { type: "pick", name }) !== null;
  const reply: SecretRequestReply | null =
    mode === "new"
      ? { type: "keep", name, value }
      : picked === null
        ? null
        : { type: "pick", name: picked };
  const canAnswer = canKeep && reply !== null && secretRequestAnswerInput(item, reply) !== null;

  const showFailure = <A, E>(result: AtomCommandResult<A, E>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    pipe(
      squashAtomCommandFailure(result),
      (failure) => secretRequestFailureMessage(failure, messages),
      setError,
    );
  };

  useSecretRequestPasteTarget(props.environmentId, item.threadId, (pasted) => {
    if (inFlight.current || !canKeep || value !== "") return false;
    flushSync(() => {
      setMode("new");
      setError(null);
      setValue(pasted);
    });
    formRef.current?.ownerDocument.getElementById(valueId)?.focus();
    return true;
  });

  const send = async (next: SecretRequestReply) => {
    const answerInput = secretRequestAnswerInput(item, next);
    if (answerInput === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer, such as a service that
    // has not taken the key yet, puts it back so Keep can be pressed again.
    const typed = value;
    setValue("");
    const result = await answer({
      environmentId: props.environmentId,
      input: answerInput,
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") return;
    setValue(typed);
    showFailure(result);
  };

  const search = async () => {
    const text = query.trim();
    if (text === "" || !canKeep) return;
    const run = ++searchRun.current;
    setSearchState((current) => startKeptSecretSearch(current, run));
    setError(null);
    const result = await findKept({
      environmentId: props.environmentId,
      input: { threadId: item.threadId, turnItemId: item.id, query: text },
    });
    if (result._tag === "Success") {
      setSearchState((current) => finishKeptSecretSearch(current, run, result.value.names));
      return;
    }
    setSearchState((current) => failKeptSecretSearch(current, run));
    if (run === searchRun.current) showFailure(result);
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (reply !== null) void send(reply);
  };

  return (
    <SecretRequestFrame ref={formRef} data-v2-item-type={item.type} onSubmit={onSubmit}>
      <SecretRequestHeader
        item={item}
        labelFor={mode === "new" ? valueId : undefined}
        privacyId={privacyId}
      />
      <SecretRequestBody>
        <SecretRequestReason item={item} />
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
          <p className="min-w-0 px-1 font-mono text-xs wrap-anywhere text-muted-foreground">
            <T>
              For <Var>{secretRequestKeepTarget(props.keep)}</Var>
            </T>
          </p>
          <ToggleGroup
            aria-label={gt`Key to use`}
            disabled={locked}
            value={[mode]}
            onValueChange={(next) => {
              const selected = next[0];
              if (selected !== "new" && selected !== "saved") return;
              // The masked field unmounts; its value must not outlive it.
              if (selected === "saved") setValue("");
              setMode(selected);
              setError(null);
            }}
          >
            <Toggle value="new">
              <T>New key</T>
            </Toggle>
            <Toggle value="saved">
              <T>Use a saved key</T>
            </Toggle>
          </ToggleGroup>
        </div>
        {mode === "new" ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div className="min-w-40 grow basis-48">
              <InputGroup>
                <SecretInputPrefix htmlFor={nameId}>
                  <T context="name a saved key">Save as</T>
                </SecretInputPrefix>
                <InputGroupInput
                  id={nameId}
                  font="mono"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  maxLength={64}
                  value={name}
                  disabled={locked}
                  aria-invalid={(name !== "" && !nameValid) || undefined}
                  aria-describedby={describedBy}
                  onChange={(event) => {
                    setName(keptSecretNameDraft(event.currentTarget.value));
                    setError(null);
                  }}
                />
              </InputGroup>
            </div>
            {input !== undefined ? (
              <div className="min-w-40 grow basis-60">
                <SecretRequestField
                  id={valueId}
                  input={input}
                  label={undefined}
                  prefix={null}
                  value={value}
                  disabled={locked}
                  invalid={error !== null}
                  describedBy={describedBy}
                  onChange={(next) => {
                    setValue(next);
                    setError(null);
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <InputGroup>
              <InputGroupInput
                id={searchId}
                type="search"
                font="mono"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={MAX_QUERY_LENGTH}
                placeholder={gt`Search saved keys`}
                aria-label={gt`Search saved keys`}
                value={query}
                disabled={locked}
                aria-describedby={describedBy}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  // A search still running for the old query must not report back.
                  searchRun.current += 1;
                  setSearchState((current) => editKeptSecretQuery(current, next));
                  setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  // Enter searches here; the card's answer stays on its button.
                  event.preventDefault();
                  void search();
                }}
              />
              <InputGroupAddon align="inline-end">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Search`}
                  disabled={locked || searching || query.trim() === ""}
                  onClick={() => void search()}
                >
                  <SearchIcon aria-hidden />
                </Button>
              </InputGroupAddon>
            </InputGroup>
            {searchState.status !== "found" ? null : searchState.found.length === 0 ? (
              <p role="status" className="px-1 text-xs text-muted-foreground">
                <T>No saved keys match. Only keys you allowed to be found show here.</T>
              </p>
            ) : (
              <div className="max-h-48 min-w-0 overflow-y-auto rounded-lg border border-border px-2.5 py-2">
                <RadioGroup
                  aria-label={gt`Saved keys`}
                  disabled={locked}
                  value={picked}
                  onValueChange={(next) => {
                    if (typeof next === "string") {
                      setSearchState((current) => pickKeptSecret(current, next));
                    }
                    setError(null);
                  }}
                >
                  {searchState.found.map((foundName) => (
                    <label
                      key={foundName}
                      className="flex min-w-0 cursor-pointer items-start gap-2.5 font-mono text-sm"
                    >
                      <Radio value={foundName} />
                      <span className="min-w-0 wrap-anywhere">{foundName}</span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
            )}
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
          <Button type="submit" disabled={submitting || !canAnswer}>
            {mode === "new" ? <T>Keep key</T> : <T>Use this key</T>}
          </Button>
          <Button
            type="button"
            variant="ghost-muted"
            disabled={submitting}
            onClick={() => void send({ type: "decline" })}
          >
            <T>Decline</T>
          </Button>
        </div>
        {keepDenied ? (
          <p className="px-1 text-xs text-muted-foreground">
            <T>Only someone who can manage secret providers here can keep keys.</T>
          </p>
        ) : null}
        {error !== null ? <SecretRequestAlert id={errorId}>{error}</SecretRequestAlert> : null}
      </SecretRequestBody>
    </SecretRequestFrame>
  );
}
