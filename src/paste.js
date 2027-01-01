// @ts-check
// The Paste journey (design "Paste", G1), moved out of plugin.js so unit tests can drive it
// with injected dependencies (thymer-jira-4mg / review finding S23): the store, the device
// auth, the shared config, the session, the client factory, the status bar and the restart
// schedule all arrive as parameters. Nothing here owns a timer or an event — plugin.js decides
// when a paste runs and re-runs it through `schedule`.

import { copiedLinks, fieldsFor, keysOf, linkify, normalizeSite } from "./issue.js";
import { cooldownMs, isCancelled } from "./jira.js";
import { identityChanged, sessionAuth } from "./device.js";
import { cacheIssue, closedGate, coolDown, pasteFailureAction } from "./refresh.js";

/** @typedef {import("../plugin.js").Config} Config */
/** @typedef {import("../plugin.js").Session} Session */
/** @typedef {import("./device.js").Auth} Auth */
/** @typedef {import("./jira.js").Client} Client */
/** @typedef {Awaited<ReturnType<typeof import("./store.js").openStore>>} Store */

/**
 * The one formula for "the stored token belongs to a different site than this device's config": no token, no auth or an empty config site can never disagree, and the
 * config site normalizes before the comparison. plugin.js computes it live at every gate —
 * initialStatus, the round's blockedBy() gate and Paste's closedGate — so a fixing Test connection or
 * Clear token opens or closes the gate without a reload (thymer-jira-60w). Exported so
 * test/paste.test.js pins it.
 * @param {Auth | null} auth the stored device auth
 * @param {string} cfgSite the config's site exactly as stored
 */
export function siteMismatchOf(auth, cfgSite) {
  return Boolean(auth?.token && cfgSite && auth.site !== normalizeSite(cfgSite));
}

/**
 * Design G1 says a line that changed during the requests means "abort and restart", with no
 * bound; this caps it so continuous typing cannot produce an unbounded fetch loop.
 */
const PASTE_RESTARTS_MAX = 3;

/** How long a bare token Jira rejected stays plain text without a request: one round period, so a key created after the first try resolves within one round (fxaj). */
export const NOT_FOUND_TTL_MS = 600_000;

/**
 * The collaborators the journey needs, all injected by plugin.js. Everything that can change
 * between runs arrives as a function; `session` is the plugin's stable in-memory object and is
 * mutated in place, exactly as it always was.
 * @typedef {object} PasteDeps
 * @property {() => Store | null} store the open store, or null while initStore has not finished
 * @property {() => Auth | null} auth the stored device auth, read fresh at every gate
 * @property {() => Config} cfg the shared configuration
 * @property {Session} session this plugin's in-memory session
 * @property {(a: Auth) => Promise<Client>} connect a gateway client for the auth; plugin.js gives every client one shared pace (thymer-jira-o8i)
 * @property {(text: string) => void} setStatus writes the status bar; every paste message is a problem or a hint of its own, so it passes no tone
 * @property {(e: unknown) => string} describe the one status-bar line per error, owned by plugin.js
 * @property {(lineGuid: string, restarts: number) => void} schedule re-runs one debounced paste; plugin.js owns the timers (thymer-jira-2on)
 * @property {() => boolean} siteMismatch true while the stored token belongs to a different site than the config (thymer-jira-60w)
 * @property {(segments: PluginLineItemSegment[]) => boolean} [claimsLine] true when the line is a registered line command (the thymer-line-commands package, tag v1.0.1); that line is never pasted into
 */

/**
 * The Paste journey: parse the line's segments for issue keys and URLs of the configured site,
 * fetch every key once, then convert text and link segments in a single
 * `replaceSegments` write and index the result. A line that changed while the requests were in
 * flight restarts, up to three times; replaceSegments itself refuses a write when the line changed
 * after the re-read (by7.2).
 * @param {PasteDeps} deps
 * @param {string} lineGuid
 * @param {number} restarts
 */
export async function runPaste(deps, lineGuid, restarts = 0) {
  const store = deps.store();
  if (!store) return;
  // The segments come first: the self-write comparison needs them, and a second key typed within
  // the TTL changes the line — that is a user edit again, never our own echo (thymer-jira-90c).
  let segs = await store.lines.readSegments(lineGuid);
  if (!segs) return;
  if (store.lines.isSelfWrite(lineGuid, segs)) return; // our own conversion write echoing back
  if (deps.claimsLine?.(segs)) return; // a "!name args" line waits for its Enter: a key inside it is no paste (kvl7.18)
  const auth = sessionAuth(deps.session, deps.auth()); // first: it can lift the halt and empty notFound
  if (closedGate({ now: Date.now(), hasToken: Boolean(auth?.token), siteMismatch: deps.siteMismatch(), authHalt: deps.session.authHalt, localCooldownUntil: deps.session.localCooldownUntil }) !== null) return;
  if (!auth) return; // closedGate already rejected the no-token case; this narrows the type

  const site = normalizeSite(deps.cfg().site);
  if (!site) return; // an empty config site would make linkify emit https:///browse/ links (thymer-jira-4jr)

  // key to "only bare text": only bare-text matches may be negative-cached (G1 step 3); a URL of the key anywhere on the line wins (22s.16).
  /** @type {Map<string, boolean>} */ const wanted = new Map();
  for (const seg of copiedLinks(segs, site)) {
    if (seg.type === "linkobj") continue; // already links: the index owns them, Paste never rewrites them
    for (const k of keysOf(seg, site)) wanted.set(k.key, (wanted.get(k.key) ?? true) && seg.type === "text");
  }
  // A bare token Jira rejected before stays plain text, before any read; a URL is always asked (22s.16, 1o8).
  for (const [k, bare] of wanted) if (bare && deps.session.notFound.has(k)) wanted.delete(k);
  if (!wanted.size) return;
  // The eligibility reads (getLineItem, getTreeContext, the record's lines) come after the key
  // scan: a line with no key — most inserted lines — must not pay for a full record read (F-1d98caff23).
  if (!(await store.lines.eligibleForPaste(lineGuid))) return;

  const { issues, halt } = await fetchIssues(deps, auth, wanted);
  if (halt) return;

  // The restart shares pasteTimers so onUnload drains it too — no timer outlives the instance (thymer-jira-2on). A later keystroke resets it through armPaste like any other entry.
  const restart = () => { if (restarts < PASTE_RESTARTS_MAX) deps.schedule(lineGuid, restarts + 1); };
  // Re-read once: if the line changed while the requests ran, start over.
  const fresh = await store.lines.readSegments(lineGuid);
  if (!fresh || JSON.stringify(fresh) !== JSON.stringify(segs)) return restart();
  if (deps.claimsLine?.(fresh)) return; // a command that registered while Jira answered owns the line now

  const { segments: out, converted } = linkify(fresh, site, deps.cfg().template, issues);
  if (!converted.size) return;

  // A cleared or replaced identity during the awaits above writes nothing (thymer-jira-by7.7).
  if (identityChanged(deps.auth(), normalizeSite(auth.site), auth.token, auth.cloudId)) return;
  if (!(await store.lines.replaceSegments(lineGuid, out, fresh))) return restart(); // one write for the whole line; a line edited since `fresh` is not written and restarts, since an edit from another device raises no local event (by7.31)
  let unindexed = 0;
  for (const [key, title] of converted) if (!(await store.lines.add(lineGuid, key, title))) unindexed++;
  if (unindexed) deps.setStatus(`Jira: ${unindexed} link(s) were written but will not update — delete them and paste again.`);
}

/**
 * Paste step "fetch": one `key in (...)` search for the whole batch (`key = <KEY>` for one key).
 * The session cache is not used: a cached issue can predate a change the links watermark already
 * passed (F-cf917e0aa8, 83r). A 401 halts the device; a 400/404 on several keys bisects, on one key it
 * negative-caches only bare-text matches (design G1 step 3); anything else starts the cooldown and
 * stops the batch. A key the reply omits is asked alone, because Jira answers a moved issue under its
 * new key (thymer-jira-9ud). Deliberately parallel to refresh.js runKeys and requery: three bisections
 * with different leaf semantics (mark-and-abort, leave-marked-and-refetch, negative-cache-and-continue),
 * so no shared helper (thymer-jira-x0s, sox0).
 * shortcut: no LINK_CHUNK cap, a line with more than 500 keys bisects; add a cap when such lines occur.
 * @param {PasteDeps} deps
 * @param {Auth} auth
 * @param {Map<string, boolean>} keys key to "only bare text"
 * @returns {Promise<{ issues: Map<string, any>, halt: boolean }>}
 */
export async function fetchIssues(deps, auth, keys) {
  const fields = fieldsFor("minimal", deps.cfg().template, deps.cfg().fields);
  /** @type {Map<string, any>} */ const issues = new Map();
  /** @type {Client | null} */ let client = null;
  /** @param {string[]} ks @returns {Promise<boolean>} whether the batch must stop */
  const ask = async (ks) => {
    const single = ks.length === 1;
    let returned = false;
    try {
      client ??= await deps.connect(auth);
      for await (const issue of client.search(single ? `key = ${ks[0]}` : `key in (${ks.join(", ")})`, fields)) {
        if (single) {
          issues.set(ks[0], issue);
          cacheIssue(deps.session, ks[0], issue); // the bounded owner in refresh.js (thymer-jira-u2y)
          break; // one issue per key
        }
        returned = true; // counted before the filter: a moved key answers under its new key
        if (!ks.includes(issue.key)) continue;
        issues.set(issue.key, issue);
        cacheIssue(deps.session, issue.key, issue);
      }
    } catch (e) {
      if (isCancelled(e)) return true; // the token was cleared or the plugin unloaded: the batch ends silently, no status and no cooldown — CLEARED_MSG stays (F-d359c20615)
      const action = pasteFailureAction(e); // the table lives in refresh.js so a unit test pins it
      if (action === "auth") {
        // Only while the stored token is still the one this client was built with: a late 401 from
        // an old token must not re-halt a device whose new token already passed (F-21579abc7f).
        if (deps.auth()?.token === auth.token) deps.session.authHalt = true; // no more calls on this device until a new token passes
        deps.setStatus(deps.describe(e));
        return true;
      }
      if (action === "skip") {
        if (!single) {
          const half = Math.ceil(ks.length / 2);
          return (await ask(ks.slice(0, half))) || (await ask(ks.slice(half)));
        }
        if (keys.get(ks[0])) deps.session.notFound.set(ks[0], true);
        return false;
      }
      deps.setStatus(deps.describe(e));
      // cooldownMs is the one owner of the wait (Retry-After honoured, clamped 60-600 s), and a
      // longer existing cooldown from the refresh path always wins (thymer-jira-abw).
      coolDown(deps.session, Date.now() + cooldownMs(/** @type {{ retryAfterMs?: number }} */ (e)));
      return true; // the gateway is stressed or unreachable: stop the batch
    }
    for (const key of ks) {
      if (issues.has(key)) continue;
      if (!single) {
        // An empty key-in reply means no requested key exists under any key: every key is missing, so none is asked alone.
        if (!returned) {
          if (keys.get(key)) deps.session.notFound.set(key, true);
          continue;
        }
        if (await ask([key])) return true;
      } else if (keys.get(key)) deps.session.notFound.set(key, true); // bare text that only looks like a key (UTF-8, SHA-256)
    }
    return false;
  };
  const halt = keys.size > 0 && (await ask([...keys.keys()]));
  return { issues, halt };
}
