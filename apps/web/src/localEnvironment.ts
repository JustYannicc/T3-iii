/** This fork's desktop app views one host it paired with; it never runs agents locally. */
export function isLocalEnvironmentDisabled(): boolean {
  return typeof window !== "undefined" && window.desktopBridge !== undefined;
}
