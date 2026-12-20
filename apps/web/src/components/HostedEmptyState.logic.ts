/**
 * Whether home offers pairing instead of waiting. Nothing is listed, and nothing will appear by
 * itself: the page's own host answered but is held, or startup ran out of time while no host,
 * not even the page's own, has registered.
 */
export function showsUnpairedHome(input: {
  readonly isReady: boolean;
  readonly listedHosts: number;
  readonly pageHostHeld: boolean;
  readonly startupTimedOut: boolean;
}): boolean {
  if (!input.isReady || input.listedHosts > 0) return false;
  return input.pageHostHeld || input.startupTimedOut;
}
