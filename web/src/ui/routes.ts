/**
 * Route predicates shared by the shell and anything that overlays it.
 *
 * This lives in its own module because two things need it and they cannot
 * import each other: `App.tsx` renders `UpdateBanner`, so the banner importing
 * `App.tsx` back would be a cycle. Two copies of the same regexes is the other
 * way to solve that, and it is the way that goes wrong quietly — a route added
 * to one list and not the other puts a dismissible banner over a live camera
 * preview, which is exactly the thing the list exists to prevent.
 */

/** Screens that own the whole viewport and draw no app bar. */
export const FULL_BLEED = [/^\/capture(\/|$)/, /^\/measure(\/|$)/];

export function isFullBleed(pathname: string): boolean {
  return FULL_BLEED.some((r) => r.test(pathname));
}
