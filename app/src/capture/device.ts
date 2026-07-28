/**
 * Which phone this is.
 *
 * Stamped onto every session, because field of view and sensor size differ
 * between handsets and a fleet is never uniform. A measurement series that
 * changes when a grower picks up a different phone is a real effect, and without
 * the model recorded it is indistinguishable from the plants having changed.
 *
 * Kept apart from `session.ts` on purpose: this is the only file in the capture
 * path that imports React Native, and session.ts is pure so it can be tested
 * without a native host.
 */

import { Platform } from 'react-native';

/**
 * Kept in step with package.json by hand.
 *
 * There is no build-time constant available without adding expo-constants, and
 * the value is only meaningful when it is accurate — a version string that lags
 * the code is worse than none, because it makes a fixed bug look present in data
 * collected after the fix. Bump this in the same commit as the package version.
 */
export const APP_VERSION = '0.1.0';

export function deviceModel(): string {
  const c: any = (Platform as any).constants ?? {};
  // Android exposes the marketing model directly. iOS does not, and rather than
  // pretending otherwise this records the OS version, which is the most specific
  // thing available without a native module.
  const model = c.Model ?? c.Brand ?? null;
  if (model) return String(model);
  return `${Platform.OS} ${Platform.Version}`;
}

export function deviceInfo(): { appVersion: string; deviceModel: string } {
  return { appVersion: APP_VERSION, deviceModel: deviceModel() };
}
