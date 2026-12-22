import {
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReasonParts,
  type SecretRequestInput,
  type SecretRequestItem,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, EyeIcon, EyeOffIcon, KeyRoundIcon, ShieldCheckIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

type FillSecret = (value: string) => boolean;
const pendingRequests = new Map<string, Set<FillSecret>>();

/** Puts a key pasted in the composer into the newest pending card of that thread that takes one. */
export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
) {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value)) : false;
}

/** Registers a mounted pending card as a paste target for its thread; `fill` says if it took the value. */
export function useSecretRequestPasteTarget(
  environmentId: EnvironmentId,
  threadId: string,
  fill: FillSecret,
) {
  const take = useEffectEvent(fill);
  const requestKey = `${environmentId}\u0000${threadId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the mounted request as a paste target for this thread
  useEffect(() => {
    const requests = pendingRequests.get(requestKey) ?? new Set<FillSecret>();
    const target = (value: string) => take(value);
    pendingRequests.set(requestKey, requests.add(target));
    return () => {
      requests.delete(target);
      if (!requests.size) pendingRequests.delete(requestKey);
    };
  }, [requestKey]);
}

export function SecretRequestFrame(props: ComponentProps<"form">) {
  return (
    <form
      {...props}
      autoComplete="off"
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    />
  );
}

export function SecretRequestBody(props: { readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
      {props.children}
    </div>
  );
}

export function SecretRequestAlert(props: { readonly id: string; readonly children: ReactNode }) {
  return (
    <p id={props.id} role="alert" className="px-1 text-xs text-destructive">
      {props.children}
    </p>
  );
}

/** Icon, title and privacy popover. The title labels `labelFor` when the card has one main input. */
export function SecretRequestHeader(props: {
  readonly item: SecretRequestItem;
  readonly labelFor: string | undefined;
  readonly privacyId: string;
}) {
  const { item } = props;
  const messages = useMessages();
  const privacyNote = secretRequestPrivacyNote(item, messages);
  return (
    <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
      <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
      {props.labelFor === undefined ? (
        <p dir="auto" className="flex-1 truncate text-sm font-medium text-foreground">
          {item.label}
        </p>
      ) : (
        <label
          dir="auto"
          htmlFor={props.labelFor}
          className="flex-1 truncate text-sm font-medium text-foreground"
        >
          {item.label}
        </label>
      )}
      <span id={props.privacyId} className="sr-only">
        {privacyNote}
      </span>
      <Popover>
        <PopoverTrigger
          type="button"
          openOnHover
          aria-describedby={props.privacyId}
          className="-mx-1 max-w-3/5"
        >
          <span className="flex min-h-6 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground">
            <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{secretRequestPrivacyLabel(item, messages)}</span>
          </span>
        </PopoverTrigger>
        <PopoverPopup
          aria-label={item.label}
          side="top"
          align="end"
          width="sm"
          padding="compact"
          touchBackdrop
        >
          <p className="text-sm font-medium wrap-anywhere">{item.label}</p>
          <p className="text-xs text-muted-foreground">{privacyNote}</p>
        </PopoverPopup>
      </Popover>
    </div>
  );
}

/** Why the agent asks, with the page it names as a link. */
export function SecretRequestReason(props: { readonly item: SecretRequestItem }) {
  const reason = secretRequestReasonParts(props.item);
  if (reason.before === "" && reason.link === null) return null;
  return (
    <p className="min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground">
      {reason.before}
      {reason.link !== null ? <HostLink href={reason.link.href} host={reason.link.host} /> : null}
      {reason.after}
    </p>
  );
}

/** The host as a text link inside the reason; the full address shows on hover and focus. */
function HostLink(props: { readonly href: string; readonly host: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={props.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4"
          />
        }
      >
        {props.host}
        <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup variant="code" side="bottom">
        {props.href}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Text before an input, split off by a rule; the title above shows it whole when this is cut. */
export function SecretInputPrefix(props: {
  readonly children: ReactNode;
  readonly htmlFor?: string;
  readonly mono?: boolean;
}) {
  const className = cn(
    "min-w-0 truncate border-e border-border pe-3 text-sm text-muted-foreground",
    props.mono && "font-mono",
  );
  return (
    <InputGroupAddon className="max-w-1/2 min-w-0 shrink-0">
      {props.htmlFor === undefined ? (
        <p className={className}>{props.children}</p>
      ) : (
        <label htmlFor={props.htmlFor} className={className}>
          {props.children}
        </label>
      )}
    </InputGroupAddon>
  );
}

export function SecretRequestField(props: {
  readonly id: string;
  readonly input: SecretRequestInput;
  readonly label: string | undefined;
  readonly prefix: string | null;
  readonly value: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy: string;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const masked = input.secret && !revealed;
  const toggleRevealed = () => {
    const field = inputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    // After a click changes a focused input's type, Chromium moves the caret to the
    // start unless the new type is laid out before the selection is restored.
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };
  const control = (
    <InputGroup>
      {props.prefix !== null ? <SecretInputPrefix mono>{props.prefix}</SecretInputPrefix> : null}
      <InputGroupInput
        ref={inputRef}
        id={props.id}
        // A CSS-masked text field still exposes its value to screen readers.
        type={masked ? "password" : "text"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        // Edge adds its own reveal button to password inputs; this field has its own toggle.
        className="[&_input::-ms-reveal]:hidden"
        placeholder={input.placeholder}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        aria-describedby={props.describedBy}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      {input.secret ? (
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Show ${{ label: input.label }}`}
            aria-pressed={revealed}
            disabled={props.disabled}
            // Keep focus, and the caret, in the input.
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleRevealed}
          >
            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
  if (props.label === undefined) return control;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label
        htmlFor={props.id}
        className="px-1 text-xs font-medium wrap-anywhere text-muted-foreground"
      >
        {props.label}
      </label>
      {control}
    </div>
  );
}
