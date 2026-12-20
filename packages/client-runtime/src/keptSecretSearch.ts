// What a keep card's "Use a saved key" search shows and may answer with. A pick is only ever a
// name from the current search's results: editing the query, starting another search or a failed
// search drops both the results and the pick, and a reply to an older search is ignored.

export const MAX_KEPT_SECRET_RESULTS = 20;

export interface KeptSecretSearch {
  readonly query: string;
  /** The search whose reply counts; 0 when none is running or shown. */
  readonly run: number;
  readonly status: "idle" | "searching" | "found" | "failed";
  readonly found: ReadonlyArray<string>;
  readonly picked: string | null;
}

export const KEPT_SECRET_SEARCH_INITIAL: KeptSecretSearch = {
  query: "",
  run: 0,
  status: "idle",
  found: [],
  picked: null,
};

export const editKeptSecretQuery = (state: KeptSecretSearch, query: string): KeptSecretSearch =>
  query === state.query ? state : { ...KEPT_SECRET_SEARCH_INITIAL, query };

/** `run` is the caller's fresh token for this search, such as an incrementing counter. */
export const startKeptSecretSearch = (state: KeptSecretSearch, run: number): KeptSecretSearch => ({
  ...state,
  run,
  status: "searching",
  found: [],
  picked: null,
});

export const finishKeptSecretSearch = (
  state: KeptSecretSearch,
  run: number,
  names: ReadonlyArray<string>,
): KeptSecretSearch =>
  run !== state.run || state.status !== "searching"
    ? state
    : { ...state, status: "found", found: names.slice(0, MAX_KEPT_SECRET_RESULTS) };

export const failKeptSecretSearch = (state: KeptSecretSearch, run: number): KeptSecretSearch =>
  run !== state.run || state.status !== "searching"
    ? state
    : { ...state, status: "failed", found: [], picked: null };

export const pickKeptSecret = (state: KeptSecretSearch, name: string): KeptSecretSearch =>
  state.status === "found" && state.found.includes(name) ? { ...state, picked: name } : state;

/** The name a "Use this key" answer may send, or null until one from the current results is picked. */
export const keptSecretSearchPick = (state: KeptSecretSearch): string | null =>
  state.status === "found" && state.picked !== null && state.found.includes(state.picked)
    ? state.picked
    : null;
