import { describe, expect, it } from "vite-plus/test";

import { showsUnpairedHome } from "./HostedEmptyState.logic";

const base = { isReady: true, listedHosts: 0, pageHostHeld: false, startupTimedOut: false };

describe("showsUnpairedHome", () => {
  it.each([
    { name: "still starting", input: base, shows: false },
    {
      name: "the page's own host answered but is held",
      input: { ...base, pageHostHeld: true },
      shows: true,
    },
    // A bound host that vanished while the page's own host never answers left home blank forever.
    {
      name: "no host registered before the startup deadline",
      input: { ...base, startupTimedOut: true },
      shows: true,
    },
    {
      name: "a host is listed",
      input: { ...base, listedHosts: 1, startupTimedOut: true },
      shows: false,
    },
    {
      name: "the catalog is not ready",
      input: { ...base, isReady: false, startupTimedOut: true },
      shows: false,
    },
  ])("$name", ({ input, shows }) => {
    expect(showsUnpairedHome(input)).toBe(shows);
  });
});
