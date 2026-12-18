// @ts-check
// Per-device secrets: the token and the cloud ID live only in this device's localStorage,
// under one key, behind four functions. Adapted from ../thymer-todo/src/device.js. The
// plugin must not call anything else here, and no other module may store auth elsewhere.

import { normalizeSite } from "./issue.js";

/** @typedef {{ site: string, token: string, cloudId?: string }} Auth */

const AUTH_KEY = "davdittrich.jira.auth";

/**
 * The stored auth, or null when this device has none yet. A stored value without a token
 * counts as no token. @returns {Auth | null}
 */
export function readAuth() {
  try {
    const a = JSON.parse(localStorage.getItem(AUTH_KEY) ?? "null");
    if (!a || typeof a.site !== "string" || typeof a.token !== "string" || !a.token) return null;
    const cloudId = typeof a.cloudId === "string" && a.cloudId ? a.cloudId : undefined;
    return { site: a.site, token: a.token, cloudId };
  } catch {
    return null; // unreadable storage counts as no token, never as a crash
  }
}

/** Stores the auth on this device. @param {Auth} auth */
export function writeAuth(auth) {
  localStorage.setItem(AUTH_KEY, JSON.stringify({ site: auth.site, token: auth.token, cloudId: auth.cloudId ?? "" }));
}

/** Deletes the stored token: the settings' Clear token button and its command. */
/** Clears on this device since load: a Clear with nothing stored leaves no value to compare, so a writer compares this count too (uwio). */
let clears = 0;
export const clearAuth = () => { clears++; localStorage.removeItem(AUTH_KEY); };
/** The clear count a writer reads beside readAuth(), for replaceAuth's `since`. */
export const clearCount = () => clears;

/**
 * Compare-and-set for a writer that awaited after it read: stores `next` (or clears on null)
 * only while the stored auth still equals `expected`, a readAuth() value. A Clear token or a
 * newer write during the wait wins (thymer-jira-by7.6). A cloud ID stored meanwhile beside an
 * `expected` without one is a round's lookup of the same pair, not a change (b36, yz8).
 * `since`, a clearCount() read beside `expected`, makes any Clear after that read win even when
 * nothing was stored (uwio).
 * @param {Auth | null} expected @param {Auth | null} next @param {number} [since] @returns {boolean} whether it wrote
 */
export function replaceAuth(expected, next, since = clears) {
  if (since !== clears) return false;
  const cur = readAuth();
  if (JSON.stringify(cur && !expected?.cloudId ? { ...cur, cloudId: undefined } : cur) !== JSON.stringify(expected)) return false;
  if (next) writeAuth(next); else clearAuth();
  return true;
}

/**
 * The one identity rule (thymer-jira-map / S18): Test connection and Save both reset timeZone,
 * issueCache and notFound through this, so the two handlers can never disagree about what a
 * change is. They used to carry differently written conditions — Save counted a re-typed
 * identical token as a change, Test did not. It lives beside replaceAuth because Paste and the
 * plugin's cancel signal read it too (by7.34). test/settings.test.js pins it.
 * @param {Auth | null} stored the auth read before the change
 * @param {string} site the normalized site being saved or tested
 * @param {string} token the effective token: the typed one, or the stored one when the field is empty
 * @param {string} [cloudId] the effective cloud ID being stored; a wrong org's negative cache must
 *   clear when the right cloud ID arrives (F-72373fc99a). Omitted keeps the site-and-token rule.
 */
export function identityChanged(stored, site, token, cloudId) {
  if (!stored || normalizeSite(stored.site) !== site || stored.token !== token) return true;
  return cloudId !== undefined && (cloudId ?? "") !== (stored.cloudId ?? "");
}

/** The one status line both Clear token routes report (thymer-jira-ybr). */
export const CLEARED_MSG = "Token cleared on this device.";
/**
 * What a status message says about Jira, which the bar icon follows: "ok" the ticket icon, "problem"
 * the warning icon, "keep" leaves icon and tooltip as they are (a hint or a progress cue says nothing about health).
 * @typedef {"ok" | "problem" | "keep"} StatusTone
 */
