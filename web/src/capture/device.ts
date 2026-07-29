/**
 * Which phone this is.
 *
 * Stamped onto every session, because field of view and sensor size differ
 * between handsets and a fleet is never uniform. A measurement series that
 * changes when a grower picks up a different phone is a real effect, and without
 * the model recorded it is indistinguishable from the plants having changed.
 *
 * ## What the web can and cannot tell you
 *
 * The native version read `Platform.constants.Model` and got "SM-G991B". A
 * browser will not tell you that. Apple has never exposed the model to the web,
 * and Chrome's userAgent reduction now sends a frozen Android version and a
 * fixed device string, so the marketing model is simply not obtainable.
 *
 * Rather than record a confident-looking string that is the same for every
 * Android phone in the greenhouse, this composes what IS distinguishing:
 * platform, browser engine and version, screen geometry and pixel ratio. Two
 * different handsets running the same browser usually differ in the screen
 * fields, and the string is honest about being an approximation.
 *
 * This is a real loss against the native app and is not disguised as a win. If
 * per-handset attribution ever needs to be exact, the fix is a device label the
 * grower sets once in settings — a human writing "bench phone 2" beats any
 * amount of fingerprinting, and it is stable across browser updates.
 */

/**
 * Kept in step with package.json by hand.
 *
 * There is no build-time constant here that is guaranteed to be accurate, and
 * the value is only meaningful when it is — a version string that lags the code
 * makes a fixed bug look present in data collected after the fix. Bump this in
 * the same commit as the package version.
 */
export const APP_VERSION = '0.1.0';

/** Set from settings. Overrides the derived string entirely when present. */
let label: string | null = null;

export function setDeviceLabel(l: string | null): void {
  label = l && l.trim() ? l.trim() : null;
}

export function deviceModel(): string {
  if (label) return label;
  if (typeof navigator === 'undefined') return 'unknown';

  const ua = navigator.userAgent;
  const platform = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : 'web';

  // Order matters: every iOS browser is Safari underneath and every Chromium
  // browser also claims Safari, so the most specific engine must be tested
  // first or everything reads as Safari.
  const engine =
    /EdgA?\//.test(ua)
      ? 'Edge'
      : /(SamsungBrowser)\//.test(ua)
        ? 'Samsung'
        : /(FxiOS|Firefox)\//.test(ua)
          ? 'Firefox'
          : /(CriOS|Chrome)\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'browser';

  const v = ua.match(/(?:Version|CriOS|FxiOS|EdgA?|SamsungBrowser|Chrome|Firefox)\/(\d+)/);
  const screen =
    typeof window !== 'undefined' && window.screen
      ? `${window.screen.width}x${window.screen.height}@${window.devicePixelRatio ?? 1}`
      : 'unknown-screen';

  return `${platform} ${engine}${v ? ` ${v[1]}` : ''} ${screen}`;
}

export function deviceInfo(): { appVersion: string; deviceModel: string } {
  return { appVersion: APP_VERSION, deviceModel: deviceModel() };
}

/**
 * Whether this is running as an installed app rather than a browser tab.
 *
 * Recorded because it predicts data loss. iOS clears a site's storage after
 * about seven days of non-use unless it has been added to the home screen, so a
 * device that is not installed is a device whose unsynced captures have a
 * deadline. The settings screen uses this to say so.
 *
 * Since 2026-07-29 it predicts one more thing. Nothing signs a device out on a
 * timer any more, so the only remaining clock on a session is this one: the
 * Supabase token and the admission marker sit in the same localStorage the seven
 * days would clear. An installed app stays signed in indefinitely; a Safari tab
 * asks for a password roughly weekly, at a moment nobody chose. The user-facing
 * wording is not changed for this, because the remedy is the one already being
 * given — add it to the home screen.
 */
export function isInstalled(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia?.('(display-mode: standalone)').matches) return true;
  return (navigator as unknown as { standalone?: boolean }).standalone === true;
}
