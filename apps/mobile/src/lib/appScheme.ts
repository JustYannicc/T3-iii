import Constants from "expo-constants";

/** This build's own URL scheme, so a dev or preview build opens the links it writes. */
export function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}
