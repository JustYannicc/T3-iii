import { describe, expect, it } from "vite-plus/test";

import {
  editKeptSecretQuery,
  failKeptSecretSearch,
  finishKeptSecretSearch,
  KEPT_SECRET_SEARCH_INITIAL,
  keptSecretSearchPick,
  pickKeptSecret,
  startKeptSecretSearch,
} from "./keptSecretSearch.ts";

const searched = (query: string, run: number, names: ReadonlyArray<string>) =>
  finishKeptSecretSearch(
    startKeptSecretSearch(editKeptSecretQuery(KEPT_SECRET_SEARCH_INITIAL, query), run),
    run,
    names,
  );

describe("keptSecretSearch", () => {
  it("answers only with a name picked from the current results", () => {
    const found = searched("key", 1, ["KEY_A", "KEY_B"]);
    expect(keptSecretSearchPick(found)).toBe(null);
    expect(keptSecretSearchPick(pickKeptSecret(found, "KEY_A"))).toBe("KEY_A");
    expect(keptSecretSearchPick(pickKeptSecret(found, "KEY_C"))).toBe(null);
  });

  it("drops a pick when the query changes, and a failed search never brings it back", () => {
    const picked = pickKeptSecret(searched("key", 1, ["KEY_A"]), "KEY_A");
    const edited = editKeptSecretQuery(picked, "other");
    expect(edited).toMatchObject({ found: [], picked: null, status: "idle" });
    const failed = failKeptSecretSearch(startKeptSecretSearch(edited, 2), 2);
    expect(failed).toMatchObject({ status: "failed", found: [], picked: null });
    expect(keptSecretSearchPick(failed)).toBe(null);
    expect(keptSecretSearchPick(pickKeptSecret(failed, "KEY_A"))).toBe(null);
  });

  it("ignores a reply to a search that a newer search or an edit replaced", () => {
    const first = startKeptSecretSearch(editKeptSecretQuery(KEPT_SECRET_SEARCH_INITIAL, "a"), 1);
    const second = startKeptSecretSearch(first, 2);
    expect(finishKeptSecretSearch(second, 1, ["OLD_KEY"])).toBe(second);
    expect(failKeptSecretSearch(second, 1)).toBe(second);
    const edited = editKeptSecretQuery(second, "ab");
    expect(finishKeptSecretSearch(edited, 2, ["KEY"])).toBe(edited);
    expect(keptSecretSearchPick(pickKeptSecret(edited, "KEY"))).toBe(null);
  });

  it("drops the pick while a new search runs, and caps results", () => {
    const picked = pickKeptSecret(searched("key", 1, ["KEY_A"]), "KEY_A");
    expect(keptSecretSearchPick(startKeptSecretSearch(picked, 2))).toBe(null);
    const many = Array.from({ length: 30 }, (_, index) => `KEY_${index}`);
    expect(searched("key", 3, many).found).toHaveLength(20);
  });
});
