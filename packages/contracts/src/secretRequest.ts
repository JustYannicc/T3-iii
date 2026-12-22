import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

/** The http(s) page a secret card may open, or null for anything else. */
export function secretRequestPageUrl(value: string): URL | null {
  // React Native's URL has no `canParse`.
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

/** A kept key's name, as secret names are written elsewhere. */
export const KeptSecretName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[A-Z][A-Z0-9_]{0,63}$/),
);
export type KeptSecretName = typeof KeptSecretName.Type;

// The secret provider checks these against its own services; here they only stay one token.
const KeepIdentifier = TrimmedNonEmptyString.check(
  Schema.isMaxLength(255),
  Schema.isPattern(/^\S+$/),
);

/**
 * A key a secret provider keeps for one of its own services, used there and never handed to T3
 * or the agent. A later request with the same name and purpose in the project reuses it.
 */
export const SecretRequestKeep = Schema.Struct({
  name: Schema.optional(KeptSecretName),
  service: KeepIdentifier,
  site: Schema.optional(KeepIdentifier),
  account: Schema.optional(KeepIdentifier),
});
export type SecretRequestKeep = typeof SecretRequestKeep.Type;

/** Where the service actually uses a kept key, as its provider reports it. */
export const SecretRequestKept = Schema.Struct({
  name: KeptSecretName,
  service: KeepIdentifier,
  site: Schema.optional(KeepIdentifier),
  account: Schema.optional(KeepIdentifier),
});
export type SecretRequestKept = typeof SecretRequestKept.Type;

/** Server stores the value under a one-use SecretRef; the thread learns only status. */
export const SecretRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    Schema.Struct({ type: Schema.Literal("save"), secret: TrimmedNonEmptyString }),
    /** A request with `fields`: one value per field name; an optional field left empty is omitted. */
    Schema.Struct({
      type: Schema.Literal("save"),
      values: Schema.Record(Schema.String, TrimmedNonEmptyString),
    }),
    Schema.Struct({ type: Schema.Literal("decline") }),
    /** Read once through a configured secret provider; only servers advertising `secretRequestReferences` accept it. */
    Schema.Struct({ type: Schema.Literal("reference"), reference: SecretReference }),
    /** A keep request: the provider keeps the value as `name`; the server keeps no copy. */
    Schema.Struct({
      type: Schema.Literal("keep"),
      name: KeptSecretName,
      secret: TrimmedNonEmptyString,
    }),
    /** A keep request: lend a key the person found with `secrets.findKept`. */
    Schema.Struct({ type: Schema.Literal("pick"), name: KeptSecretName }),
  ]),
});
export type SecretRequestAnswerInput = typeof SecretRequestAnswerInput.Type;

/** Names for what the person typed on a pending keep card; never values, never to the agent. */
export const SecretRequestFindKeptInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type SecretRequestFindKeptInput = typeof SecretRequestFindKeptInput.Type;

export const SecretRequestFindKeptResult = Schema.Struct({ names: Schema.Array(KeptSecretName) });
export type SecretRequestFindKeptResult = typeof SecretRequestFindKeptResult.Type;

/** A key pasted into the composer, kept out of chat in an owner-only file like a `file` answer. */
export const SecretStorePastedInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    value: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  }),
  /** Read once through a configured secret provider; only servers advertising `pastedSecretReferences` accept it. */
  Schema.Struct({ threadId: ThreadId, reference: SecretReference }),
]);
export type SecretStorePastedInput = typeof SecretStorePastedInput.Type;

export const SecretStorePastedResult = Schema.Struct({ file: Schema.String });
export type SecretStorePastedResult = typeof SecretStorePastedResult.Type;

/** What the agent reads when its card ends without a secret. */
export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Don't ask for it in chat or another way; say what's blocked and go on without it.",
  cancelled:
    "The card closed with the run. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer in time. Don't ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

const SECRET_REQUEST_FAILURE_MESSAGES = {
  load_failed: "Could not load the secret request.",
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Update the app and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  reference_unreadable: "Could not read the secret from the secret provider.",
  record_failed: "Saved the secret, but could not update the request.",
  invalid_ref: "That secretRef is not valid.",
  read_failed: "Could not read the secret.",
  ref_unavailable:
    "That secretRef was already used or does not exist. Ask the user again with request_secret.",
  ref_expired: "That secretRef expired. Ask the user again with request_secret.",
  consume_failed: "Could not use that secretRef. Try again.",
  keep_unsupported: "No secret provider here can keep keys.",
  keep_unavailable: "The secret provider did not answer. Try again.",
  name_taken: "A key with that name already exists. Search for it instead.",
  name_shared: "That key is already used by something else, so it can't be lent here.",
  not_findable: "That key can't be used here.",
  consumer_failed:
    "The service could not take this key, so this request ended. Check the key before the agent asks again.",
  consumer_pending: "The key is saved, but the service hasn't taken it yet. Try again in a moment.",
  not_a_keep_request: "This request does not keep keys.",
  kept_other_answer:
    "This request already has another key. Answer with the same key and name, or decline.",
  kept_unclaimed:
    "The key is kept, but the agent stopped waiting for it. It can use the key by name next time.",
  purpose_mismatch:
    "This request was opened for another use. Ask again with a new clientRequestId.",
  keeper_changed:
    "The secret provider changed since this card opened, so nothing was sent. Ask again for a new card.",
  not_a_file_request:
    'The user did not save this secret for shell use. Ask again with request_secret and delivery: "file".',
} as const;

export const SecretRequestFailureReason = Schema.Literals(
  Object.keys(SECRET_REQUEST_FAILURE_MESSAGES) as Array<
    keyof typeof SECRET_REQUEST_FAILURE_MESSAGES
  >,
);
export type SecretRequestFailureReason = typeof SecretRequestFailureReason.Type;

export class SecretRequestError extends Schema.TaggedError<SecretRequestError>()(
  "SecretRequestError",
  {
    reason: SecretRequestFailureReason,
    /** The secret provider a `reference_unreadable` answer named. */
    provider: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "reference_unreadable" && this.provider !== undefined) {
      return `Could not read the secret from the secret provider "${this.provider}". Unlock it and try again, or enter the value.`;
    }
    return SECRET_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
