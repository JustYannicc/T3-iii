import { pipe } from "effect/Function";
import {
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestReference,
  configuredSecretSources,
  secretRequestValue,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type SecretProviderId,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { T, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { InputGroup, InputGroupInput } from "../ui/input-group";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
import { KeptSecretRequestForm } from "./KeptSecretRequestForm";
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
import { WorkLogRow } from "./WorkLog";

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = secretRequestDisplay(item, props.visibility, messages);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "saved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  return item.keep !== undefined ? (
    <KeptSecretRequestForm environmentId={props.environmentId} item={item} keep={item.keep} />
  ) : (
    <PendingSecretRequestForm environmentId={props.environmentId} item={item} />
  );
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

/** A label written as an environment variable name, the only kind worth repeating as a prefix. */
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,47}$/;

function useSecretRequestSources(environmentId: EnvironmentId) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.secretRequestReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? configuredSecretSources(secretProviders, messages)
    : NO_SOURCES;
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const multiple = item.fields !== undefined;
  // A reference answers one value, so a card with fields is always typed.
  const configuredSources = useSecretRequestSources(props.environmentId);
  const sources = multiple ? NO_SOURCES : configuredSources;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [reference, setReference] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  const inputs = secretRequestInputs(item, messages);
  const inputId = (index: number) => `${formId}-${index}`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;

  const formRef = useRef<HTMLFormElement>(null);
  useSecretRequestPasteTarget(props.environmentId, item.threadId, (value) => {
    if (inFlight.current || source !== null) return false;
    const index = inputs.findIndex(
      (input) => input.secret && !secretRequestValue(values, input.key).trim(),
    );
    const input = inputs[index];
    if (!input) return false;
    flushSync(() => {
      setError(null);
      setValues((current) => ({ ...current, [input.key]: value }));
    });
    formRef.current?.ownerDocument.getElementById(inputId(index))?.focus();
    return true;
  });

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer puts the values back.
    const typed = values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => secretRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (source === null) {
      void send({ type: "save", values });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };

  const prefix = !multiple && VARIABLE_NAME.test(item.label) ? item.label : null;
  const field = (input: SecretRequestInput, index: number) => (
    <SecretRequestField
      key={input.key}
      id={inputId(index)}
      input={input}
      // A single input is labelled by the card title.
      label={multiple ? input.label : undefined}
      prefix={prefix}
      value={secretRequestValue(values, input.key)}
      disabled={submitting}
      invalid={error !== null}
      describedBy={describedBy}
      onChange={(value) => setValues((current) => ({ ...current, [input.key]: value }))}
    />
  );

  return (
    <SecretRequestFrame
      ref={formRef}
      data-v2-item-type={item.type}
      onSubmit={onSubmit}
      // On click, not pointerdown: the mousedown that follows a pointerdown
      // moves focus back off the input. A click that ends a text selection
      // leaves it alone so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target))
          return;
        if (event.target.closest("input, button, a")) return;
        const ownerDocument = event.currentTarget.ownerDocument;
        if (ownerDocument.defaultView?.getSelection()?.isCollapsed === false) return;
        const empty = inputs.findIndex((input) => !secretRequestValue(values, input.key).trim());
        ownerDocument.getElementById(inputId(Math.max(empty, 0)))?.focus();
      }}
    >
      <SecretRequestHeader
        item={item}
        labelFor={multiple ? undefined : inputId(0)}
        privacyId={privacyId}
      />
      <SecretRequestBody>
        <SecretRequestReason item={item} />
        {multiple ? <div className="flex min-w-0 flex-col gap-2">{inputs.map(field)}</div> : null}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {sources.length > 0 ? (
            <SecretSourceSelect
              value={source?.id ?? null}
              sources={sources}
              label={item.label}
              disabled={submitting}
              onValueChange={(next) => {
                setSourceId(next);
                setError(null);
              }}
            />
          ) : null}
          {multiple ? null : (
            <div className={prefix ? "min-w-0 grow basis-72" : "min-w-40 flex-1"}>
              {source === null ? (
                inputs.map(field)
              ) : (
                <InputGroup>
                  {prefix !== null ? <SecretInputPrefix mono>{prefix}</SecretInputPrefix> : null}
                  <InputGroupInput
                    id={inputId(0)}
                    font="mono"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder={source.referencePlaceholder}
                    value={reference}
                    disabled={submitting}
                    aria-invalid={error !== null || undefined}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      setReference(event.currentTarget.value);
                      setError(null);
                    }}
                  />
                </InputGroup>
              )}
            </div>
          )}
          {/* One group, so a narrow pane wraps both buttons together. */}
          <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            <Button type="submit" disabled={submitting || !canSave}>
              <T>Save securely</T>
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
        </div>
        {error !== null ? <SecretRequestAlert id={errorId}>{error}</SecretRequestAlert> : null}
      </SecretRequestBody>
    </SecretRequestFrame>
  );
}
