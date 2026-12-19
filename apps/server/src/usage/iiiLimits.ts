import {
  ForwardCompatibleArray,
  IsoDateTime,
  TrimmedNonEmptyString,
  type HttpQuotaAccount,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const III_LIMITS_PATH = "/v1/iii/limits";

/** The gateway serves an answer for 90 seconds after its reading; a kept copy is never older. */
const III_FRESH_MS = 90_000;

const IiiDisplayWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  provider: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  effectiveUsedPercent: Schema.NullOr(Schema.Number),
  weighting: Schema.String,
  effectiveResetsAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
type IiiDisplayWindow = typeof IiiDisplayWindow.Type;

/** Version 1 of `GET /v1/iii/limits`; the pool summary is never read, so it is not decoded. */
export const IiiLimitsAnswer = Schema.Struct({
  version: Schema.Literal(1),
  observedAt: IsoDateTime,
  freshUntil: IsoDateTime,
  complete: Schema.Boolean,
  recovery: Schema.Array(
    Schema.Struct({
      modelIds: Schema.Array(TrimmedNonEmptyString),
      state: Schema.String,
      resetsAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  display: Schema.Struct({ windows: ForwardCompatibleArray(IiiDisplayWindow) }),
});
export type IiiLimitsAnswer = typeof IiiLimitsAnswer.Type;

export const decodeIiiLimitsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(IiiLimitsAnswer),
);

/** The limits URL a client base URL implies: same origin and base path, nothing else. */
export function iiiLimitsUrlFor(baseUrl: string): string | undefined {
  const base = trustedUrl(baseUrl);
  return base === undefined ? undefined : `${base}${III_LIMITS_PATH}`;
}

/**
 * The limits URL for an OpenAI-style base URL whose path ends in `/v1`, such as Codex's
 * `base_url`: that path followed by `/iii/limits`. Undefined for any other path.
 */
export function iiiLimitsUrlForV1Base(baseUrl: string): string | undefined {
  const base = trustedUrl(baseUrl);
  return base !== undefined && /\/v1$/.test(new URL(base).pathname)
    ? `${base}/iii/limits`
    : undefined;
}

/** A configured limits URL in the form `iiiLimitsUrlFor` produces, for exact comparison. */
export function normalizeIiiLimitsUrl(value: string): string | undefined {
  const url = trustedUrl(value);
  return url?.endsWith(III_LIMITS_PATH) ? url : undefined;
}

// HTTPS (plain HTTP only on loopback), with no credentials, query, fragment or trailing slash.
function trustedUrl(value: string): string | undefined {
  const url = URL.parse(value.trim());
  if (!url || url.username || url.password || url.search || url.hash) return undefined;
  const loopback =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function isIiiLimitsUrl(value: string): boolean {
  const url = URL.parse(value.trim());
  return url !== null && url.pathname.replace(/\/+$/, "").endsWith(III_LIMITS_PATH);
}

/** Seconds or an HTTP date; anything else waits a minute. Never longer than 15 minutes. */
export function retryAfterMs(header: string | undefined, now: number): number {
  const fallback = 60_000;
  const value = header?.trim() ?? "";
  const seconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  const wait = Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
  return Math.min(wait, 15 * 60_000);
}

export interface IiiReading {
  readonly answer: IiiLimitsAnswer;
  readonly fetchedAt: number;
}

/**
 * The refill of `model`, only from a fresh, complete answer that lists the model exactly once as
 * exhausted with a future reset. Display figures and the pool summary never count.
 */
export function iiiRecoveryResetAt(
  reading: IiiReading,
  model: string | null,
  now: number,
): string | null {
  const { answer, fetchedAt } = reading;
  const observedAt = Date.parse(answer.observedAt);
  if (
    model === null ||
    !answer.complete ||
    !(now < Date.parse(answer.freshUntil)) ||
    !(now - fetchedAt <= III_FRESH_MS) ||
    !(observedAt <= now)
  ) {
    return null;
  }
  const listed = answer.recovery.flatMap((entry) => entry.modelIds);
  // Claude Code's 1M-context suffix and a thinking suffix are not part of the routed id.
  const full = model.replace(/\[1m\]$/i, "");
  const base = full.replace(/\([^)]*\)$/, "");
  const id = listed.includes(full) ? full : listed.includes(base) ? base : undefined;
  if (id === undefined || listed.filter((candidate) => candidate === id).length !== 1) return null;
  const entry = answer.recovery.find((candidate) => candidate.modelIds.includes(id));
  if (entry?.state !== "exhausted" || entry.resetsAt === null) return null;
  const resetsAt = Date.parse(entry.resetsAt);
  if (!(resetsAt > now) || !(resetsAt > observedAt)) return null;
  return DateTime.formatIso(DateTime.makeUnsafe(resetsAt));
}

const PROVIDERS = {
  claude: { label: "Claude pool", driver: "claudeAgent" },
  codex: { label: "Codex pool", driver: "codex" },
} as const satisfies Record<string, { label: string; driver: string }>;

const KIND_LABELS = { session: "Session", weekly: "Weekly", monthly: "Monthly" } as const;

function knownKind(window: IiiDisplayWindow): keyof typeof KIND_LABELS | undefined {
  if (window.kind === "other") return undefined;
  if (window.provider === "claude") {
    if (window.id === "five_hour") return window.kind === "session" ? "session" : undefined;
    if (window.id === "seven_day" || /^seven_day_[a-z0-9_]+$/.test(window.id)) {
      return window.kind === "weekly" ? "weekly" : undefined;
    }
    return undefined;
  }
  if (window.provider === "codex" && (window.id === "primary" || window.id === "secondary")) {
    return window.kind;
  }
  return undefined;
}

/**
 * The bound driver's pool windows as a display-only quota account. Only known ids show; an
 * estimate says so, a withheld figure stays hidden rather than reading as 0, and a duplicated
 * scope shows nothing. Another driver's pool is left to a source bound to that driver, so two
 * sources on one gateway never show a pool twice.
 */
export function iiiQuotaAccounts(
  answer: IiiLimitsAnswer,
  bound: { readonly instanceId: ProviderInstanceId; readonly driver: ProviderDriverKind },
): ReadonlyArray<typeof HttpQuotaAccount.Type> {
  const rows = new Map<string, { provider: keyof typeof PROVIDERS; row: QuotaWindow } | null>();
  for (const window of answer.display.windows) {
    if (window === undefined || !Object.hasOwn(PROVIDERS, window.provider)) continue;
    const kind = knownKind(window);
    if (kind === undefined) continue;
    const scope = window.modelIds?.length ? [...window.modelIds].toSorted().join(", ") : undefined;
    const id = [window.id, kind, ...(scope ? [scope] : [])].join(":");
    const key = `${window.provider}\u0000${id}`;
    if (rows.has(key)) {
      rows.set(key, null);
      continue;
    }
    const percent = window.effectiveUsedPercent;
    const estimate = window.weighting === "assumed_equal";
    if (
      percent === null ||
      !(percent >= 0 && percent <= 100) ||
      (!estimate && window.weighting !== "measured")
    ) {
      rows.set(key, null);
      continue;
    }
    rows.set(key, {
      provider: window.provider as keyof typeof PROVIDERS,
      row: {
        id,
        kind,
        label: `${KIND_LABELS[kind]}${scope ? ` · ${scope}` : ""}${estimate ? " (estimate)" : ""}`,
        usedPercent: percent,
        ...(window.effectiveResetsAt ? { resetsAt: window.effectiveResetsAt } : {}),
      },
    });
  }
  const accounts: Array<typeof HttpQuotaAccount.Type> = [];
  for (const [provider, { label, driver }] of Object.entries(PROVIDERS)) {
    if (driver !== bound.driver) continue;
    const windows = [...rows.values()].flatMap((entry) =>
      entry?.provider === provider ? [entry.row] : [],
    );
    if (windows.length === 0) continue;
    accounts.push({ id: `iii-${provider}`, label, providerInstanceId: bound.instanceId, windows });
  }
  return accounts;
}

type QuotaWindow = (typeof HttpQuotaAccount.Type)["windows"][number];
