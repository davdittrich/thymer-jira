// @ts-check
// One refresh run (design "Refresh cycle", File 13): the 10-minute rule, the shared round
// start time, watermarks and fingerprints, the per-query membership and batch with its 400
// bisection, the ticket upserts, the result regions, the link batch and the daily recheck. All
// gateway traffic arrives as the injected `jira` client; all Thymer writes as the injected `store`.
// A round writes ticket records, the result notes, the titles of indexed link lines and its own
// state, nothing else. Pure of SDK and DOM.

import { COOLDOWN_FLOOR_MS, JiraError, cooldownMs } from "./jira.js";
import { LEVELS, NOT_FOUND, browseUrl, parseJiraTime, fieldsFor, fieldsMd, formatComments, formatJqlTime, highestLevel, levelFields, linkTitle, normalizeSite, plan, resolveLevel, resultTable, showsCard, stale, TABLE_ROWS, tableColumns, tableSignature, toMarkdown, withUpdatedFilter } from "./issue.js";

const ROUND_MS = 600_000; // the shared round is 10 minutes old before another may run
const OVERLAP_MS = 120_000; // watermarks reach 2 minutes back so clock skew cannot drop an update
const TARGET_CAP = 500; // per-target cap of the membership and of the batch; a truncated batch warns and advances the watermark to its newest issue
const LINK_CHUNK = 500; // P0.9 (GET): 512 accepted, 1024 rejected; a rejection bisects (q3u)
const IMPORT_CHUNK = 256; // by-key fetches (step 3) do not bisect, so they keep the smaller chunk
const RENEW_MS = 60_000; // a long round renews its lock this often, so no other round starts beside it (8oo)
const FAIL_STREAK = 3; // record writes that fail in a row end a batch's writes for this round (50w)
const ORPHAN_TRASH_MAX = 10; // a wrong orphan verdict trashes at most this many ticket records in one pass

/** Where the batch of a query starts: where its lines are behind from, else its watermark (5yr4). @param {{ wm: number | null, behind?: number } | undefined} mark */
const startOf = (mark) => mark?.behind ?? mark?.wm ?? null;

/** The name a message gives a query: its JQL, as the user never sees the id. @param {{ jql: string }} t */
const queryName = (t) => {
  const jql = [...t.jql.trim().replace(/\s*[\r\n\u2028\u2029]\s*/g, " ")];
  return `query "${jql.length > 40 ? `${jql.slice(0, 40).join("")}…` : jql.join("")}"`;
};

/** @param {{ jql: string }} t */
const goneNote = (t) => new Error(`the note of ${queryName(t)} no longer exists — open Jira settings and remove the query or choose another note`);

/** A copy of `e` that describe() names the query of; a copy, as a thrown object may be shared or frozen. @param {unknown} e @param {{ jql: string }} t */
const ofQuery = (e, t) => Object.assign(e instanceof JiraError ? new JiraError(e.kind, e.message, e) : new Error(asError(e).message, { cause: e }), { query: queryName(t) });

/** A watermark only moves forward from the start of its batch (22s.7, 5yr4). @param {number | null} next @param {number | null | undefined} prev */
const advances = (next, prev) => next != null && (prev == null || next > prev);

/** The newest parseable `fields.updated` of `issues` in epoch ms, null when none parses. @param {any[]} issues */
function maxUpdated(issues) {
  /** @type {number | null} */ let max = null;
  for (const issue of issues) {
    const p = parseJiraTime(issue?.fields?.updated);
    if (Number.isFinite(p) && (max == null || p > max)) max = p;
  }
  return max;
}

/** The oldest `updated` of the failed issues, `at` so far; an undated one holds the whole watermark. @param {number | null} at @param {any} issue */
function lowerTo(at, issue) {
  const p = parseJiraTime(issue?.fields?.updated);
  return Math.min(at ?? Infinity, Number.isFinite(p) ? p : -Infinity);
}

/**
 * The first closed gate of the set both a round and a paste consult, or null: a token, no site
 * mismatch, no auth halt, past the local cooldown. blockedBy() adds its three round-only gates on top;
 * src/paste.js's runPaste uses this set so the conjunction has exactly one owner (thymer-jira-7wf).
 * @param {{ now: number, authHalt: boolean, hasToken: boolean, siteMismatch: boolean, localCooldownUntil?: number }} o
 */
export function closedGate(o) {
  if (!o.hasToken) return "no-token";
  if (o.siteMismatch) return "site-mismatch";
  if (o.authHalt) return "auth-halt";
  if (o.now < (o.localCooldownUntil ?? 0)) return "cooldown";
  return null;
}

/**
 * The paste journey's per-failure decision table (design G1 step 3 / CUJ 6): "auth" halts the
 * device until a new token passes, "skip" negative-caches bare-text keys and moves to the next
 * key, "stop" cools down and ends the batch. Everything that is not auth or a per-key miss
 * stops — a stressed or unreachable gateway must not be hammered. Extracted so
 * test/refresh.test.js fails when a mapping changes (thymer-jira-b17).
 * @param {unknown} err what fetchIssues caught
 * @returns {"auth" | "skip" | "stop"}
 */
export function pasteFailureAction(err) {
  if (err instanceof JiraError) {
    if (err.kind === "auth") return "auth";
    if (err.kind === "missing" || err.kind === "bad-request") return "skip";
  }
  return "stop";
}

/** Holds this device back until `until`; a longer cooldown already set wins (thymer-jira-abw). @param {{ localCooldownUntil?: number }} session @param {number} until */
export function coolDown(session, until) {
  session.localCooldownUntil = Math.max(session.localCooldownUntil ?? 0, until);
}

/** issueCache holds whole issues for the session; past this many, the oldest inserted goes first. */
export const ISSUE_CACHE_MAX = 500;

/**
 * The one owner of session.issueCache writes: a bounded FIFO so a long day cannot grow the map
 * without limit (thymer-jira-u2y). notFound expires its entries itself (expiring in src/store.js, fxaj).
 * Also the one writer of session.lastIssue, the settings preview's issue source (thymer-jira-4r7):
 * link-only users cache issues here too, so the preview is fed for them as well.
 * @param {{ issueCache: Map<string, any>, lastIssue?: any }} session @param {string} key @param {any} issue
 */
export function cacheIssue(session, key, issue) {
  session.issueCache.delete(key); // an update of a cached key re-inserts at the newest end and never evicts another entry (thymer-jira-rss)
  if (session.issueCache.size >= ISSUE_CACHE_MAX) {
    const oldest = session.issueCache.keys().next();
    if (!oldest.done) session.issueCache.delete(oldest.value);
  }
  session.issueCache.set(key, issue);
  session.lastIssue = issue;
}

/**
 * The one rule for a current cached issue (v1ja): the watermarks are shared between devices and
 * the cache is not, so a cached issue counts only when Jira's `updated` still equals its own.
 * @param {{ issueCache: Map<string, any> }} session @param {string} key @param {unknown} updated
 */
function currentIssue(session, key, updated) {
  const issue = session.issueCache.get(key);
  return updated !== undefined && issue?.fields?.updated === updated ? issue : undefined;
}

/**
 * Why a round may not start, or null when it may: every closedGate gate, then no saved site (a
 * token stored before Save would write links to an empty host), plus nothing running and
 * the shared round at least 10 minutes old (unset counts as old). The one list a round decides by
 * and a manual Refresh now reports from.
 * @param {{ now: number, round: number | null, running: boolean, authHalt: boolean, hasToken: boolean, hasSite: boolean, siteMismatch: boolean, localCooldownUntil?: number }} o
 * @returns {"no-token" | "site-mismatch" | "auth-halt" | "cooldown" | "no-site" | "running" | "recent" | null}
 */
export function blockedBy(o) {
  return closedGate(o) ?? (!o.hasSite ? "no-site" : o.running ? "running" : o.round != null && o.now - o.round < ROUND_MS ? "recent" : null);
}

/** @param {unknown} e @returns {Error} */
const asError = (e) => (e instanceof Error ? e : new Error(String(e)));

/** A cap cut a result: nothing failed, so the round shows a failure in its place. @param {string} message */
const capNotice = (message) => Object.assign(new Error(message), { notice: true });

/** A failure that belongs to one query: the round continues past it. @param {unknown} e */
const isolated = (e) => e instanceof JiraError && (e.kind === "bad-request" || e.kind === "forbidden" || e.kind === "missing");

/**
 * The session's completed comment list for an issue that has not changed. A round that a rate
 * limit dropped has already cached its issues, so the retry asks only for the rest and every
 * round makes progress (thymer-jira-p1k).
 * @param {{ issueCache: Map<string, any> }} session @param {any} issue
 */
function knownComments(session, issue) {
  const held = currentIssue(session, issue.key, issue.fields.updated)?.fields;
  return held && held.comment?.total === issue.fields.comment.total ? held.comment : undefined;
}

/** Ends the round carrying its result; caught at the top of refresh(). */
class Stop extends Error {
  /** @param {any} result */
  constructor(result) {
    super("refresh: round ended");
    this.result = result;
  }
}


/**
 * The state every step of one round shares: the collaborators, the error and write counts, and
 * the three guards.
 * @typedef {Awaited<ReturnType<typeof openRound>>} Round
 */

/**
 * Opens a round: takes the round lock (step 1) and resolves the queries it runs. Without `lock` it neither reads nor writes the shared round.
 * @param {{ jira: import("./jira.js").Client, store: any, config: { site: string, template: string, level: string, targets: import("../plugin.js").Target[], fields?: import("./issue.js").LevelFieldSets }, session: import("../plugin.js").Session, now: () => number }} deps @param {boolean} [lock]
 */
async function openRound({ jira, store, config, session, now }, lock = true) {
  const t0 = now();
  const site = normalizeSite(config.site);
  /** @type {unknown[]} */ const errors = [];
  const count = { fetched: 0, written: 0 };
  /** Every issue fetched this round, by key. Each was asked with the template's fields, so it renders a title. @type {Map<string, any>} */ const fetched = new Map();
  /** The keys asked by key this round that gave no issue, so no result write asks them again; true when the cause is already in `errors`. Only upsertKeys writes it. @type {Map<string, boolean>} */ const unanswered = new Map();
  /** The queries this round runs: a target with a blank JQL or note is skipped, and "default" resolves here, once, from the config level read at the start of the round. */
  const targets = (config.targets ?? []).filter((t) => t && typeof t.jql === "string" && t.jql.trim() && typeof t.note === "string" && t.note.trim()).map((t) => ({ ...t, level: resolveLevel(t, config) }));

  // Step 1: the round lock, keeping the previous value for step 7.
  const prevRound = lock ? await store.state.getRound() : null;
  if (lock && !(await store.state.setRound(t0))) throw new Error("the round lock could not be written to the hidden Jira data collection; nothing was sent"); // no lock, no round (kr0)
  let stamp = t0;
  let ownsLock = lock; // also false once another round holds it (or the store refused the renewal): that round ends at its next write (8oo, p8d)
  /** True while the shared round is still this round's stamp. */
  const ownsRound = async () => ownsLock && (await store.state.getRound()) === stamp;
  /** Writes the shared round only while it is still this round's: another device's lock stays (8oo). @param {number} ms */
  const setOwnRound = async (ms) => { if (await ownsRound()) await store.state.setRound(ms); };
  /** What step 4 saw of the result notes, for the orphan pass: the keys their regions hold, and false once a region was not read (kvl7.9). */
  const regions = { keys: /** @type {Set<string>} */ (new Set()), ok: true };

  /** The result refresh() resolves with when nothing ended it early. */
  const outcome = () => ({ ...count, ...(errors.length ? { errors } : {}) });

  /**
   * The rendered bodies one upsert needs at its level — ADF is converted only here, only for
   * create and update actions, never for a skip, and only for a part whose hash moved (c3u)
   * or that left the level: the part is emptied.
   * @param {string} level @param {any} issue @param {{ description: boolean, comments: boolean }} redo
   * @returns {Record<string, string>}
   */
  const renderFor = (level, issue, redo) => {
    const list = levelFields(config.fields, level);
    const holds = (/** @type {string} */ id) => list.some((f) => f.id === id);
    /** @type {Record<string, string>} */ const rendered = { fieldsMd: fieldsMd(list, issue) }; // short: rewritten with every update, no part hash of its own
    if (redo.description) rendered.descriptionMd = holds("description") ? toMarkdown(issue?.fields?.description) : "";
    if (redo.comments) rendered.commentsMd = holds("comment") ? formatComments(issue?.fields?.comment?.comments, session.timeZone ?? "UTC", issue?.fields?.comment?.total) : "";
    return rendered;
  };

  /**
   * The step-7 global rules: auth restores the round and halts; rate/server write a shared
   * cooldown honouring Retry-After; network and invalid-reply restore the round and set the
   * local 60 s cooldown. Always ends the round.
   * @param {any} e @returns {Promise<never>}
   */
  const failGlobal = async (e) => {
    errors.push(e);
    const kind = e instanceof JiraError ? e.kind : "network";
    if (kind === "rate" || kind === "server") {
      const wait = cooldownMs(e); // this branch only sees JiraErrors, so Retry-After may be on it
      const failedAt = now(); // Retry-After counts from the reply, not from the round start
      await setOwnRound(failedAt - ROUND_MS + wait);
      coolDown(session, failedAt + wait); // closedGate reads the same wait for paste (thymer-jira-abw)
      throw new Stop(outcome());
    }
    await setOwnRound(prevRound ?? t0 - ROUND_MS); // no recent round left, so other devices are not blocked (CUJ 6)
    if (kind === "auth") throw new Stop({ ...outcome(), halted: "auth" });
    if (kind !== "cancelled") coolDown(session, now() + COOLDOWN_FLOOR_MS); // cancelled (token cleared or unload): as if the round never ran (F-d359c20615)
    throw new Stop(outcome());
  };

  /** Called before every write: a cancelled client writes nothing more, or an old and a new instance could create records for one key at once (F-ffcc3f16a2). Call it outside any try around a single write, which would swallow the Stop. It also renews the round lock. */
  const stopIfCancelled = async () => {
    if (jira.cancelled()) await failGlobal(new JiraError("cancelled", "cancelled"));
    if (ownsLock && now() - stamp >= RENEW_MS) {
      ownsLock = (await store.state.getRound()) === stamp;
      if (ownsLock) {
        stamp = now(); // every write passes here, so a long round keeps its lock in every write phase (8oo)
        ownsLock = await store.state.setRound(stamp);
      }
      if (jira.cancelled()) await failGlobal(new JiraError("cancelled", "cancelled")); // again: the renewal awaited
      if (!ownsLock) { // another device holds the round now: write nothing more, restore nothing (setOwnRound skips), no cooldown
        errors.push(new Error("another device took the refresh round; this round stopped"));
        throw new Stop(outcome());
      }
    }
  };

  // me.timeZone is fetched once, before the first watermarked query.
  /** @type {string | null} */ let tz = session.timeZone ?? null;
  /** @returns {Promise<string>} */
  const timeZone = async () => {
    if (tz) return tz;
    try {
      const me = await jira.me();
      tz = typeof me?.timeZone === "string" && me.timeZone ? me.timeZone : "UTC";
    } catch (e) {
      await failGlobal(e);
    }
    session.timeZone = tz;
    return /** @type {string} */ (tz);
  };

  return { jira, store, config, session, now, t0, site, targets, errors, count, fetched, unanswered, regions, outcome, renderFor, failGlobal, stopIfCancelled, ownsRound, timeZone };
}

/** One issue enters the round: counted, cached for the session and kept for this round's titles and link rewrites under the key that was asked (0uhd). @param {Round} round @param {any} issue @param {string} [key] */
function keep({ count, session, fetched }, issue, key = issue.key) {
  count.fetched++;
  cacheIssue(session, issue.key, issue);
  fetched.set(key, issue);
}

/**
 * One key asked by itself at `level`: the issue Jira answers with, which carries a new key when the
 * ticket moved (thymer-jira-9ud), or null when there is none. Any other failure ends the round.
 * @param {Round} round @param {string} key @param {string} [level] @returns {Promise<any>}
 */
async function askAlone(round, key, level = "minimal") {
  const { jira, config, session, failGlobal } = round;
  try {
    for await (const issue of jira.search(`key = ${key}`, fieldsFor(level, config.template, config.fields), { known: (/** @type {any} */ x) => knownComments(session, x) })) {
      keep(round, issue, key);
      return issue;
    }
  } catch (e) {
    if (!isolated(e)) await failGlobal(e);
  }
  return null;
}

/** Step 2. @param {Round} round */
async function loadWatermarks({ store, config, session, site, targets }) {
  // Step 2: watermark fingerprints. A changed {jql, level, note, template, site} or {template, site}
  // clears the affected watermark; a template or site change also empties the issue cache.
  const linkFp = JSON.stringify({ template: config.template, site });
  const wmL0 = await store.state.getWatermark("links");
  const linksStale = Boolean(wmL0 && wmL0.fp !== linkFp);
  if (linksStale) {
    await store.state.setWatermark("links", null, null);
    session.issueCache.clear();
  }
  /** The level is the resolved one, so a "default" query follows a config level change. @param {any} t */
  const fpOf = (t) => JSON.stringify({ jql: t.jql, level: t.level, note: t.note, template: config.template, site });
  /** @type {Map<string, { wm: number | null, fp: string | null, behind?: number }>} fresh watermarks per target id */
  const targetWm = new Map();
  for (const t of targets) {
    const wm = await store.state.getWatermark(t.id);
    if (wm && wm.fp !== fpOf(t)) await store.state.setWatermark(t.id, null, null);
    if (wm && wm.fp === fpOf(t)) targetWm.set(t.id, wm);
  }
  return { linkFp, wmL0, linksStale, fpOf, targetWm };
}

/**
 * The stored rows of the ticket store, or null with the error recorded: a store throw must not escape the round (thymer-jira-03f).
 * @param {Round} round @returns {Promise<Array<{ key: string, hash: string, parts?: { description?: string, comments?: string }, level?: "minimal" | "extended" | "complete", setId?: string }> | null>}
 */
async function readRows({ store, errors }) {
  try {
    return await store.tickets.rows();
  } catch (e) {
    errors.push(asError(e));
    return null;
  }
}

/** The one rule for "this link entry is marked not found": its title ends with NOT_FOUND. @param {{ title?: unknown }} e */
const isMarked = (e) => String(e.title).endsWith(NOT_FOUND);

/**
 * One query's share of a round. `keys` is its membership (step 0, Jira's order); `issues` its
 * updated batch (step 1), `cut` at the cap; `collected` the batch keys a higher level owns (F7).
 * @typedef {{ t: any, keys: string[], truncated: boolean, memberFailed: boolean, issues: any[], cut: boolean, collected: Set<string>, stalled: boolean, failed: boolean, failedAt: number | null }} Run
 */

/**
 * Step 0: the membership (keys and `updated`) of every usable query, with the epoch restriction (an unbounded
 * JQL gets a 400, P0.3), then level(key): the highest resolved level among the queries naming the
 * key. F4: when any membership failed or was cut at the cap, a key never falls below the level its
 * stored stamp proves, so a higher-level query that did not list it cannot downgrade it.
 * @param {Round} round
 */
async function fetchMembership(round) {
  const { jira, store, targets, errors, failGlobal, timeZone } = round;
  /** @type {Run[]} */ const runs = [];
  /** @type {Map<string, unknown>} */ const updatedOf = new Map();
  for (const t of targets) {
    // No run: its watermark and mark stay, so a restored note gets what changed meanwhile (bcv1).
    if (store.results.gone(t.note)) {
      errors.push(goneNote(t));
      continue;
    }
    const epoch = formatJqlTime(0, await timeZone());
    /** @type {Run} */ const run = { t, keys: [], truncated: false, memberFailed: false, issues: [], cut: false, collected: new Set(), stalled: false, failed: false, failedAt: null };
    runs.push(run);
    try {
      for await (const issue of jira.search(withUpdatedFilter(t.jql, epoch), ["key", "updated"])) {
        if (run.keys.length >= TARGET_CAP) {
          run.truncated = true;
          break;
        }
        run.keys.push(issue.key);
        updatedOf.set(issue.key, issue.fields?.updated);
      }
    } catch (e) {
      if (!isolated(e)) await failGlobal(e);
      errors.push(ofQuery(e, t)); // isolated: this target only, the round continues without its writes
      run.memberFailed = true;
      continue;
    }
    if (run.truncated && t.form !== "table") errors.push(capNotice(`${queryName(t)}: more than ${TARGET_CAP} issues match; result lines of tickets that left the query are not removed`)); // writeTable names the tickets a table leaves out
  }
  /** @type {Map<string, string>} */ const levelOf = new Map();
  for (const run of runs) for (const key of run.keys) levelOf.set(key, highestLevel([levelOf.get(key), run.t.level]));
  /** @type {any[]} */ const entries = store.lines.index();
  const live = new Set(entries.filter((e) => !isMarked(e)).map((e) => e.key));
  const dead = new Set(entries.filter(isMarked).map((e) => e.key));
  for (const [key, pinned] of store.lines.pins()) {
    if (!live.has(key) && (dead.has(key) || !levelOf.has(key))) continue; // a detached pin only raises a key a query names: a marked one is the daily recheck's (kvl7.28), an unnamed one is shown nowhere (rivm); the pin itself stays
    levelOf.set(key, highestLevel([levelOf.get(key), ...pinned])); // a live link line, or an off entry of a key a query names, raises its level (kvl7.21): step 3 fetches it at that level
  }
  /** @type {Map<string, string>} */ const stamps = new Map();
  if (runs.some((r) => r.memberFailed || r.truncated)) {
    const rows = await readRows(round);
    if (!rows) for (const r of runs) r.memberFailed = true; // an unreadable store takes no write this round
    else for (const r of rows) if (r.level) stamps.set(r.key, r.level); // a row of an older format proves no level
    for (const [key, level] of levelOf) levelOf.set(key, highestLevel([level, stamps.get(key)]));
  }
  return { runs, updatedOf, levelOf, floorOf: (/** @type {string} */ key) => stamps.get(key) ?? "minimal", handled: new Set(/** @type {string[]} */ ([])), failedKeys: new Set(/** @type {string[]} */ ([])) };
}

/**
 * The one upsert half of every step that writes ticket records (step 1, step 3 and the hidden-store
 * refresh): plans the issues at `level` against the stored rows, then upserts each changed one with
 * only the body parts whose hash moved. A store failure is recorded, never thrown: the failed keys
 * come back with the oldest failed `updated` (the watermark stays below it, 50w), and FAIL_STREAK
 * failures in a row end the helper and fail the rest. Reads the rows only when it has an issue (7u3).
 * @param {Round} round @param {string} level @param {any[]} issues
 * @returns {Promise<{ failed: Set<string>, failedAt: number | null, stuck: boolean }>}
 */
async function upsertAt(round, level, issues) {
  const { store, config, errors, count, renderFor, stopIfCancelled } = round;
  /** @type {Set<string>} */ const failed = new Set();
  /** @type {number | null} */ let failedAt = null;
  /** @param {any} issue */
  const fail = (issue) => {
    failed.add(issue.key);
    failedAt = lowerTo(failedAt, issue);
  };
  if (!issues.length) return { failed, failedAt, stuck: false };
  const rows = await readRows(round);
  if (!rows) {
    for (const issue of issues) fail(issue);
    return { failed, failedAt, stuck: false };
  }
  const entries = plan(issues, rows, level, config.fields);
  let inARow = 0;
  for (let i = 0; i < entries.length; i++) {
    const p = entries[i];
    if (p.action === "skip") continue; // G5-10: an unchanged ticket is never converted nor written
    await stopIfCancelled();
    // One failing ticket must not block the rest (50w): it is caught alone.
    try {
      await store.tickets.upsert(p.issue, p.owned, renderFor(level, p.issue, p.redo));
      count.written++;
      inARow = 0;
    } catch (e) {
      errors.push(asError(e));
      fail(p.issue);
      if (++inARow >= FAIL_STREAK) { // a store that refuses every write: the rest wait for the next round
        for (const rest of entries.slice(i + 1)) if (rest.action !== "skip") fail(rest.issue);
        return { failed, failedAt, stuck: true };
      }
    }
  }
  return { failed, failedAt, stuck: false };
}

/**
 * Step 3, the one path that fetches keys by `key in (...)` and upserts them: chunks of
 * IMPORT_CHUNK, each fetched with the fields of `level`, then upserted through upsertAt. Used by
 * a round for the keys step 1 left out, and by the Embed command for its key (kvl7.14,
 * v1ja). Not bisected: a refusal is recorded and the next chunk goes on. Jira answers a moved key
 * with an issue under its new key, so that reply makes each omitted key of the chunk be asked alone,
 * and its record stays under the asked key (0uhd). Needs an open round (openRound), with or without
 * the lock.
 * @param {Round} round @param {string[]} keys @param {string} level @param {Run[]} [runs] the round's queries, to name the one a refused chunk belongs to
 * @returns {Promise<{ fetched: Map<string, any>, failed: Set<string> }>} the issues Jira answered, and the keys whose write failed
 */
export async function upsertKeys(round, keys, level, runs = []) {
  const { jira, config, session, errors, unanswered, failGlobal } = round;
  /** @type {Map<string, any>} */ const got = new Map();
  /** @type {Set<string>} */ const failed = new Set();
  for (let i = 0; i < keys.length; i += IMPORT_CHUNK) {
    const chunk = keys.slice(i, i + IMPORT_CHUNK);
    /** @type {any[]} */ const issues = [];
    let refused = false;
    let moved = false;
    try {
      for await (const issue of jira.search(`key in (${chunk.join(", ")})`, fieldsFor(level, config.template, config.fields), { known: (/** @type {any} */ x) => knownComments(session, x) })) {
        if (!chunk.includes(issue.key)) { moved = true; continue; }
        keep(round, issue);
        got.set(issue.key, issue);
        issues.push(issue);
      }
    } catch (e) {
      if (!isolated(e)) await failGlobal(e);
      const owners = runs.filter((r) => chunk.some((k) => r.keys.includes(k)));
      errors.push(owners.length === 1 && chunk.every((k) => owners[0].keys.includes(k)) ? ofQuery(e, owners[0].t) : e); // a chunk that queries share is nobody's alone
      refused = true; // a later page can be refused: the tickets that came are stored all the same
    }
    // Only then: a dead key that is merely omitted would cost one more request in every round.
    if (moved && !refused) for (const k of chunk) {
      if (got.has(k)) continue;
      const issue = await askAlone(round, k, level);
      if (!issue) continue;
      got.set(k, issue);
      issues.push({ ...issue, key: k });
    }
    for (const k of chunk) if (!got.has(k)) unanswered.set(k, refused);
    const res = await upsertAt(round, level, issues);
    for (const k of res.failed) failed.add(k);
    if (res.stuck) { // the store refuses every write: no further chunk is asked (r1y)
      for (const k of keys.slice(i + IMPORT_CHUNK)) { failed.add(k); unanswered.set(k, true); }
      break;
    }
  }
  return { fetched: got, failed };
}

/**
 * Step 3 outside a round, for the Embed command (kvl7.14): runs upsertKeys without the round lock, so it
 * never stops a round of another device (5225), and a cooldown it meets stays local.
 * A failure that ends a round (auth, rate, cancelled) returns that round's outcome, which carries
 * `halted` and `errors`; a normal run returns upsertKeys' `{ fetched: Map, failed }` and the round's
 * `errors`, so the command can give the reason. The caller checks `session.running` and the gates first.
 * @param {Parameters<typeof openRound>[0]} deps @param {string[]} keys @param {string} level
 * @returns {Promise<(Awaited<ReturnType<typeof upsertKeys>> & { errors: unknown[] }) | { fetched: number, written: number, halted?: "auth", errors?: unknown[] }>}
 */
export async function upsertNow(deps, keys, level) {
  const round = await openRound(deps, false);
  try {
    return { ...(await upsertKeys(round, keys, level)), errors: round.errors };
  } catch (u) {
    if (u instanceof Stop) return u.result;
    throw u;
  }
}

/**
 * Step 1: each query's updated batch, oldest first, with the fields of its own level. The batch's
 * keys whose level(key) equals the query's level are upserted now; a key a higher level owns is
 * collected for step 3 (F7), never upserted at the lower level. The watermark is saved here unless
 * the query collected a key, which step 3 resolves first.
 * @param {Round} round @param {Awaited<ReturnType<typeof loadWatermarks>>} marks @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function syncTargets(round, marks, members) {
  const { jira, config, session, errors, failGlobal, timeZone } = round;
  const { levelOf, floorOf, handled, failedKeys } = members;
  for (const run of members.runs) {
    if (run.memberFailed) continue;
    const { t } = run;
    const start = startOf(marks.targetWm.get(t.id));
    const since = formatJqlTime(start ? start - OVERLAP_MS : 0, await timeZone());
    try {
      // Oldest first, so a target over the cap syncs in batches that each advance the watermark.
      for await (const issue of jira.search(withUpdatedFilter(t.jql, since, "ORDER BY updated ASC"), fieldsFor(t.level, config.template, config.fields), { max: TARGET_CAP, known: (/** @type {any} */ i) => knownComments(session, i) })) {
        if (run.issues.length >= TARGET_CAP) {
          run.cut = true;
          break;
        }
        run.issues.push(issue);
        keep(round, issue);
      }
    } catch (e) {
      if (!isolated(e)) await failGlobal(e);
      errors.push(ofQuery(e, t)); // isolated: this target's batch only; its membership still gets a region
      run.failed = true;
      continue;
    }
    // A truncated batch advances the watermark only when its newest issue is past the start of the
    // batch (null counts as past); otherwise 500+ issues share one overlap window and it stalls.
    const batchMax = run.cut ? maxUpdated(run.issues) : null;
    run.stalled = run.cut && !advances(batchMax, start);
    if (run.stalled) errors.push(capNotice(`${queryName(t)}: more than ${TARGET_CAP} issues share one ${OVERLAP_MS / 60_000}-minute update window; narrow the JQL`));
    else if (run.cut) errors.push(capNotice(`${queryName(t)}: more than ${TARGET_CAP} issues match; the oldest ${TARGET_CAP} were synced, the rest follow in later rounds`));
    /** @type {any[]} */ const own = [];
    for (const issue of run.issues) {
      const level = highestLevel([levelOf.get(issue.key), floorOf(issue.key), t.level]); // a key no membership named: this query's level, never below its stamp when a membership failed or was cut (F4)
      levelOf.set(issue.key, level);
      if (level === t.level) own.push(issue);
      else run.collected.add(issue.key);
    }
    for (const issue of own) handled.add(issue.key);
    const res = await upsertAt(round, t.level, own);
    run.failedAt = res.failedAt;
    for (const k of res.failed) failedKeys.add(k);
    // Written and saved now, so a rate limit on a later target or on the links keeps this work (96d).
    if (!run.collected.size) await saveTargetWatermark(round, marks, run);
  }
}

/**
 * Step 3 of a round: the keys step 1 left unwritten, fetched by key at level(key) through upsertKeys:
 * a key a higher level owned that no batch upserted, a membership key with no ticket record, and a
 * key whose row is stale at its level (stale(): no level, a lower one, or a changed field list). Then
 * the watermarks step 1 held back: a query that collected a key saves its own after the key is written.
 * @param {Round} round @param {Awaited<ReturnType<typeof loadWatermarks>>} marks @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function upsertMissing(round, marks, members) {
  const { levelOf, handled, failedKeys, runs } = members;
  const { config } = round;
  const collected = new Set(runs.flatMap((r) => [...r.collected]));
  const rows = levelOf.size ? await readRows(round) : [];
  /** @type {Map<string, string[]>} */ const need = new Map(LEVELS.map((l) => [l, []]));
  if (rows) {
    const have = new Map(rows.map((r) => [r.key, r]));
    for (const [key, level] of levelOf) {
      if (handled.has(key) || failedKeys.has(key)) continue;
      const row = have.get(key);
      if (stale(row, level, config.fields) || collected.has(key)) /** @type {string[]} */ (need.get(level)).push(key);
    }
  }
  for (const [level, keys] of need) {
    if (!keys.length) continue;
    const res = await upsertKeys(round, keys, level, runs);
    for (const k of res.failed) failedKeys.add(k);
    for (const k of res.fetched.keys()) handled.add(k); // upserted for a membership this round: the orphan pass skips it (kvl7.9)
    for (const k of keys) if (!res.fetched.has(k)) failedKeys.add(k); // a refused chunk or an omitted key is unwritten too
  }
  for (const run of runs) {
    if (!run.collected.size) continue;
    for (const issue of run.issues) {
      if (!run.collected.has(issue.key) || !(failedKeys.has(issue.key) || !rows)) continue;
      run.failedAt = lowerTo(run.failedAt, issue);
    }
    await saveTargetWatermark(round, marks, run);
  }
}

/** The one issue a result shows for a key: the one fetched this round, else a current cached one. Paste can evict or replace a cached one during an await, so a writer looks each key up once. @param {Round} round @param {Awaited<ReturnType<typeof fetchMembership>>} members @param {string} key */
const issueFor = ({ fetched, session }, members, key) => fetched.get(key) ?? currentIssue(session, key, members.updatedOf.get(key));

/**
 * Fetches `keys` by key through upsertKeys, each at the highest of level(key) and `floor`; returns the keys Jira answered.
 * A key that gave no issue earlier in the round is not asked again.
 * @param {Round} round @param {Awaited<ReturnType<typeof fetchMembership>>} members @param {string[]} keys @param {string} [floor]
 */
async function fetchAtLevel(round, members, keys, floor) {
  /** @type {Set<string>} */ const got = new Set();
  for (const level of LEVELS) {
    const ks = keys.filter((k) => !round.unanswered.has(k) && highestLevel([members.levelOf.get(k) ?? members.floorOf(k), floor]) === level);
    if (ks.length) for (const k of (await upsertKeys(round, ks, level, members.runs)).fetched.keys()) got.add(k);
  }
  return got;
}

/**
 * Step 4 for a query of form "table" (kvl7.25): one row per ticket, at most what the importer keeps.
 * The signature of the inputs is compared first, so an unchanged table costs no fetch and no render.
 * Otherwise every ticket that lacks a column field is asked by key, once in a round; a field still missing then is
 * an empty cell, and a ticket Jira did not return leaves the table as it is. All keys protect their
 * records from the orphan pass, the ones without a row too.
 * @param {Round} round @param {Awaited<ReturnType<typeof fetchMembership>>} members @param {Run} run
 */
async function writeTable(round, members, run) {
  const { store, config, site, errors, unanswered, regions, stopIfCancelled } = round;
  const { t } = run;
  const held = await store.results.read(t.note);
  if (held.gone) return held;
  for (const k of [...run.keys, ...held.keys]) regions.keys.add(k);
  const all = [...new Set(run.keys)];
  const keys = all.slice(0, TABLE_ROWS - 1); // one row is the header
  const hidden = all.length - keys.length;
  if (hidden > 0) errors.push(capNotice(`${queryName(t)}: a table holds ${keys.length} tickets: ${run.truncated ? "at least " : ""}${hidden} ticket${hidden === 1 ? " is" : "s are"} not shown`));
  const columns = tableColumns(config.fields, t.level);
  const signature = tableSignature(columns, keys.map((k) => [k, members.updatedOf.get(k)]), site);
  if (held.signature === signature) return { keys, changed: 0 };
  const issues = new Map(keys.map((k) => [k, issueFor(round, members, k)]));
  const lacking = keys.filter((k) => { const f = issues.get(k)?.fields; return !f || columns.some((c) => !(c.id in f)); });
  const got = await fetchAtLevel(round, members, lacking, t.level);
  for (const k of got) issues.set(k, round.fetched.get(k));
  const absent = lacking.filter((k) => !got.has(k));
  if (absent.length) {
    const omitted = absent.filter((k) => unanswered.get(k) === false);
    if (omitted.length) errors.push(new Error(`${queryName(t)}: Jira did not return ${omitted[0]}${omitted.length > 1 ? ` and ${omitted.length - 1} more` : ""}; the table stays as it was`));
    return { keys, changed: 0 };
  }
  await stopIfCancelled();
  return store.results.writeTable(t.note, keys, signature, resultTable(columns, keys.map((k) => issues.get(k)), site));
}

/**
 * Step 4: each query's note holds exactly its membership, in query order. A title comes from an
 * issue fetched this round, else a current cached one; a key with neither keeps the line's title.
 * A key with no title source whose line is missing is fetched by key first (kvl7.42); a key whose
 * line exists keeps the line's title.
 * A truncated membership proves only the keys it holds, so the lines the note already has follow
 * them and none is deleted. A query of form "table" with tickets goes through writeTable. A note that
 * no longer exists is reported and the round goes on. A query whose lines were behind is current after
 * its write, so its mark goes (5yr4).
 * @param {Round} round @param {Awaited<ReturnType<typeof loadWatermarks>>} marks @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function writeResults(round, marks, members) {
  const { store, config, site, errors, count, regions, stopIfCancelled } = round;
  /** The write of a query of form "list", and the clear of a table query without tickets. @param {Run} run */
  const writeList = async (run) => {
    const { t } = run;
    let keys = run.keys;
    const issues = new Map(keys.map((k) => [k, issueFor(round, members, k)]));
    /** The one title rule: linkTitle of the issue the key shows; undefined when there is none. @param {string} key */
    const titleOf = (key) => {
      const issue = issues.get(key);
      return issue?.fields ? linkTitle(issue, config.template) : undefined;
    };
    const held = run.truncated || keys.some((k) => titleOf(k) === undefined) ? await store.results.read(t.note) : null;
    if (held?.gone) return held;
    if (run.truncated && held) {
      const more = held.lines.filter((/** @type {string} */ k) => !issues.has(k));
      for (const k of more) issues.set(k, issueFor(round, members, k));
      keys = [...keys, ...more];
    }
    // A created line with no title source would show a bare key, so its ticket is asked by key (kvl7.42).
    const shown = new Set(held?.lines ?? []);
    const bare = held ? keys.filter((k) => titleOf(k) === undefined && !shown.has(k)) : [];
    for (const k of await fetchAtLevel(round, members, bare)) issues.set(k, round.fetched.get(k));
    const entries = keys.map((key) => ({ key, url: browseUrl(site, key), title: titleOf(key), recordGuid: showsCard(t.level) ? store.tickets.guidOf(key) ?? undefined : null })); // null at minimal: the line shows no card, and an old one goes
    await stopIfCancelled();
    return store.results.write(t.note, entries);
  };
  for (const run of members.runs) {
    if (run.memberFailed) {
      regions.ok = false; // its region was not read: no key of it is known
      continue;
    }
    const { t } = run;
    await stopIfCancelled();
    try {
      const wrote = t.form === "table" && run.keys.length ? await writeTable(round, members, run) : await writeList(run);
      if (wrote.gone) errors.push(goneNote(t)); // an empty region: its keys protect nothing (F3)
      else {
        count.written += wrote.changed ?? 0;
        for (const k of wrote.keys) regions.keys.add(k);
        const mark = marks.targetWm.get(t.id);
        if (mark?.behind != null && !run.failed && !run.stalled) { // any form: a switch to a table must leave no mark
          await stopIfCancelled();
          await store.state.setWatermark(t.id, mark.wm, mark.fp);
        }
      }
    } catch (e) {
      if (e instanceof Stop) throw e; // an auth or rate stop from the by-key fetch ends the round
      errors.push(ofQuery(e, t)); // a store throw must not escape the round (thymer-jira-03f)
      regions.ok = false;
    }
  }
}

/**
 * Step 3b: the link batch, and the hidden-store refresh that rides on it. Link keys no query
 * fetched this round are asked at minimal; a stored ticket no query upserted or collected and no link
 * names is asked at the level of its stamp with the updated filter, so an unchanged ticket costs no
 * fetch, unless stale() says its row must be fetched again: that key is asked without the filter
 * (kvl7.22). A key that is both is asked once, at its stamp level. Fetched stored keys are upserted
 * through upsertAt. Not-found marks are excluded (the daily recheck re-checks them). A filtered key
 * whose membership time the filter would drop is not asked at all (8z2w).
 * @param {Round} round @param {boolean} reconcile @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function fetchLinks(round, reconcile, members) {
  const { jira, store, config, site, session, errors, count, failGlobal, stopIfCancelled, timeZone, fetched } = round;
  /** @type {import("./store.js").LinkEntry[]} */ const allEntries = store.lines.index();
  /** @type {import("./store.js").LinkEntry[]} */ const active = allEntries.filter((e) => onSite(e, site) && !isMarked(e));
  const rows = await readRows(round);
  const rowOf = new Map((rows ?? []).map((r) => [r.key, r]));
  const pins = store.lines.pins();
  /** The level a stored or linked key is asked at: its row's level, never below a pin of a live link line (F22-3, kvl7.21). @param {string} key */
  const levelFor = (key) => highestLevel([rowOf.get(key)?.level, ...(pins.get(key) ?? [])]);
  /** A stored key whose row is stale at its level: asked without the updated filter, so an unchanged ticket still gets the new fields (kvl7.22). @param {string} key */
  const isStale = (key) => rowOf.has(key) && stale(rowOf.get(key), levelFor(key), config.fields);
  const linkKeys = new Set(active.map((e) => e.key));
  const wantedLinks = [...linkKeys].filter((k) => !fetched.has(k));
  const wantedStored = [...rowOf.keys()].filter((k) => !fetched.has(k) && !linkKeys.has(k));
  /** The keys whose issue moves the links watermark: the link entries' and the stored tickets'. */
  const watch = [...linkKeys, ...rowOf.keys()];

  /** True once a bisection hit an existing-but-failing leaf: the links watermark then holds back (thymer-jira-8nb). */
  let linkAborted = !rows; // an unreadable ticket store asks no stored key, so the watermark must not pass their updates
  /** @type {Map<string, Map<string, any>>} fetched stored tickets by stamp level and record key, upserted once all chunks ran */
  const storedIssues = new Map();
  /** @param {string} level @param {any} issue its `key` is the record's */
  const toStore = (level, issue) => storedIssues.set(level, (storedIssues.get(level) ?? new Map()).set(issue.key, issue));
  if (wantedLinks.length || wantedStored.length) {
    const wmL = await store.state.getWatermark("links");
    const filter = wmL && wmL.wm != null ? formatJqlTime(wmL.wm - OVERLAP_MS, await timeZone()) : null;
    // The daily round queries link keys unfiltered, so an absent key there proves "not found"; a stored key with no link entry has nothing to mark and keeps the filter.
    const linksSince = reconcile ? null : filter;
    const wm = wmL?.wm ?? NaN;
    // JQL counts in minutes, so only a time a full minute below the filter's is surely dropped by it.
    const settledBelow = wm - OVERLAP_MS - 60_000;
    /** True when the membership already shows that a filtered request would not return the key. An unreadable time compares false, so the key is asked. @param {string} key */
    const isSettled = (key) => parseJiraTime(members.updatedOf.get(key)) < settledBelow;

    /** Appends ` (not found)` to every unmarked entry of `key`, once. @param {string} key */
    const markMissing = async (key) => {
      for (const entry of active.filter((x) => x.key === key)) {
        if (isMarked(entry)) continue;
        await stopIfCancelled();
        try {
          const r = await store.lines.rewrite(entry.line, entry.key, entry.title, `${entry.title}${NOT_FOUND}`);
          if (r === "written") count.written++;
        } catch (e) {
          errors.push(asError(e)); // a store throw must not escape the round (thymer-jira-03f)
        }
      }
    };

    /**
     * One `key in (...)` chunk at one level. A 400 bisects to single-key leaves; each leaf is verified
     * with a bare `key = <KEY>` (fields ["key"], no updated filter): a bare 400 marks the
     * entry ` (not found)` on line and index (a stored key with no entry marks nothing), a bare success
     * aborts the bisection and surfaces bad-request. A completed unfiltered reply of link keys also
     * asks each key it omits alone: Jira answers a moved issue under its new key, so a reply there
     * belongs to the old key and no reply marks it (thymer-jira-9ud). Deliberately parallel to step 6's requery below: two occurrences
     * with different leaf semantics (mark-and-abort vs leave-marked-and-refetch), so no
     * shared helper — the editing-workflow rule abstracts only at three-plus (thymer-jira-x0s).
     * @param {string[]} keys @param {string} level @param {string | null} since @param {boolean} ask whether an omitted key is asked alone
     */
    const runKeys = async (keys, level, since, ask) => {
      if (linkAborted) return;
      /** @type {Set<string>} */ const got = new Set();
      let movedAndChanged = false;
      try {
        for await (const issue of jira.search(withUpdatedFilter(`key in (${keys.join(", ")})`, since), fieldsFor(level, config.template, config.fields), { known: (/** @type {any} */ x) => knownComments(session, x) })) {
          got.add(issue.key);
          keep(round, issue);
          if (!keys.includes(issue.key) && parseJiraTime(issue.fields?.updated) > wm) movedAndChanged = true;
          if (keys.includes(issue.key) && rowOf.has(issue.key)) toStore(level, issue); // a moved key's new key has its own level
        }
      } catch (e) {
        const kind = e instanceof JiraError ? e.kind : "network";
        if (kind !== "bad-request") {
          await failGlobal(e);
          return;
        }
        if (keys.length === 1) {
          try {
            for await (const _ of jira.search(`key = ${keys[0]}`, ["key"])) void _; // exists: the chunk's 400 was not about this key
            errors.push(e); // abort the bisection and surface it
            linkAborted = true;
          } catch (leafErr) {
            if (!isolated(leafErr)) {
              await failGlobal(leafErr);
              return;
            }
            await markMissing(keys[0]); // the key is genuinely bad
          }
          return;
        }
        const half = Math.ceil(keys.length / 2);
        await runKeys(keys.slice(0, half), level, since, ask);
        await runKeys(keys.slice(half), level, since, ask);
        return;
      }
      // A stored key with no link entry is asked alone only when the reply shows a moved issue (0uhd).
      if (since != null) {
        // A filtered reply does not say which asked key moved: the omitted ones run again unfiltered, which asks each alone.
        if (movedAndChanged) await runKeys(keys.filter((k) => !got.has(k)), level, null, ask);
        return;
      }
      if (!ask && [...got].every((k) => keys.includes(k))) return;
      for (const key of keys) {
        if (got.has(key)) continue;
        const issue = await askAlone(round, key, level);
        if (!issue) await markMissing(key);
        else if (rowOf.has(key)) toStore(level, { ...issue, key });
      }
    };

    /** @param {string[]} keys @param {string | null} since @param {boolean} ask */
    const runLevels = async (keys, since, ask) => {
      for (const level of LEVELS) {
        for (const old of [false, true]) {
          const filtered = old ? null : since;
          const ofLevel = keys.filter((k) => levelFor(k) === level && isStale(k) === old && !(filtered && isSettled(k)));
          for (let i = 0; i < ofLevel.length; i += LINK_CHUNK) {
            await runKeys(ofLevel.slice(i, i + LINK_CHUNK), level, filtered, ask);
            if (linkAborted) return;
          }
        }
      }
    };
    await runLevels(wantedLinks, linksSince, true);
    if (!linkAborted) await runLevels(wantedStored, filter, false);
    for (const [level, issues] of storedIssues) {
      if ((await upsertAt(round, level, [...issues.values()])).failed.size) linkAborted = true; // a failed ticket write holds the links watermark back, so its update is fetched again
    }
  }

  return { allEntries, active, linkAborted, watch };
}

/** Step 4, links. @param {Round} round @param {import("./store.js").LinkEntry[]} allEntries @returns {Promise<boolean>} true when a write stayed unconfirmed */
async function rewriteLinks({ store, config, errors, count, fetched, stopIfCancelled }, allEntries) {
  /** Set when a rewrite threw or deferred: the links watermark must not advance past an unconfirmed write (thymer-jira-8nb). */
  let linkWritesUnconfirmed = false;
  for (const entry of allEntries) {
    const issue = fetched.get(entry.key);
    if (!issue) continue;
    await stopIfCancelled();
    try {
      const r = await store.lines.rewrite(entry.line, entry.key, entry.title, linkTitle(issue, config.template));
      if (r === "written") count.written++;
      if (r === "deferred") linkWritesUnconfirmed = true; // src/store.js rewriteAction() answers "deferred" for recent edits and failed segment writes
    } catch (e) {
      errors.push(asError(e));
      linkWritesUnconfirmed = true;
    }
  }
  return linkWritesUnconfirmed;
}

/**
 * Step 5 for one target, after its writes succeeded. An empty first query stores nothing: a
 * device clock ahead of Jira's would skip issues until the next change (gz1). The lines of a list are
 * written later in the round, so the watermark carries the start of this batch until they are (5yr4).
 * @param {Round} round @param {Awaited<ReturnType<typeof loadWatermarks>>} marks @param {Run} run
 */
async function saveTargetWatermark({ store, stopIfCancelled, t0 }, { fpOf, targetWm }, run) {
  if (run.stalled || run.failed || !run.issues.length) return;
  await stopIfCancelled();
  const { t } = run;
  const start = startOf(targetWm.get(t.id));
  const newest = maxUpdated(run.issues);
  // At most the round start, or a change made during the round could sit below the next window (uxb9). Just below the oldest failed issue, so the 2-minute overlap fetches it again (50w).
  const maxUp = newest == null ? null : Math.min(newest, t0, (run.failedAt ?? Infinity) - 1);
  if (maxUp == null || !Number.isFinite(maxUp) || !advances(maxUp, start)) return;
  // shortcut: a batch cut at TARGET_CAP sets no mark, so a long query moves on although every round is interrupted; a line can keep an old title then, until its ticket changes.
  const behind = t.form === "table" || run.cut ? undefined : start ?? 0; // a table compares its signature instead
  await store.state.setWatermark(t.id, maxUp, fpOf(t), behind);
  targetWm.set(t.id, { wm: maxUp, fp: fpOf(t), behind });
}

/**
 * Step 5 for the links. @param {Round} round @param {Awaited<ReturnType<typeof loadWatermarks>>} marks
 * @param {Awaited<ReturnType<typeof fetchLinks>>} links @param {boolean} linkWritesUnconfirmed
 */
async function saveLinkWatermark({ store, fetched, stopIfCancelled, t0 }, { linkFp, wmL0, linksStale }, { watch, linkAborted }, linkWritesUnconfirmed) {
  const newest = maxUpdated(watch.map((key) => fetched.get(key)));
  const maxLink = newest == null ? null : Math.min(newest, t0); // at most the round start, as for a query (uxb9)
  // The watermark advances only when every wanted link was fetched and written or unchanged:
  // an aborted bisection or an unconfirmed rewrite leaves the rest to be re-fetched (thymer-jira-8nb).
  await stopIfCancelled();
  const wmLinks = linksStale ? null : wmL0?.wm ?? null;
  if (advances(maxLink, wmLinks) && !linkAborted && !linkWritesUnconfirmed) await store.state.setWatermark("links", maxLink, linkFp);
}

/**
 * Step 6. The daily pass: the first round baselines the day; a daily round rechecks the marked
 * links. No target is swept: a ticket that left a query leaves its note's region at step 4.
 * @param {Round} round @param {boolean} reconcile @param {Awaited<ReturnType<typeof fetchLinks>>} links @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function reconcileDaily(round, reconcile, { allEntries, active, linkAborted }, members) {
  const { store, t0, stopIfCancelled } = round;
  await stopIfCancelled();
  const reconciled = await store.state.getReconciled();
  if (reconciled == null) {
    await store.state.setReconciled(t0); // round 1 baselines it, whatever the caller passed
  } else if (reconcile) {
    // A failed link rewrite is retried tomorrow, not every round (50w), so the day completes either way.
    await recheckMarked(round, allEntries, active);
    await stopIfCancelled();
    await store.state.setReconciled(t0);
    if (!linkAborted) await trashOrphans(round, members);
  }
}

/**
 * Step 6, tickets: the daily round hands the store the keys this round saw named (the region keys of
 * the result notes, the keys a query upserted) and the store trashes the ticket records nothing
 * names (kvl7.9). It runs only after every target region was read, the links were fetched whole and
 * while the round lock is still this round's; the store checks the lock again before each trash.
 * A throw from the store is recorded, a Stop is not swallowed.
 * @param {Round} round @param {Awaited<ReturnType<typeof fetchMembership>>} members
 */
async function trashOrphans({ store, errors, regions, stopIfCancelled, ownsRound }, members) {
  if (!regions.ok) return;
  await stopIfCancelled();
  if (!(await ownsRound())) return;
  try {
    await store.tickets.trashOrphans({
      regionKeys: regions.keys,
      skip: members.handled,
      max: ORPHAN_TRASH_MAX,
      ownsRound: async () => { await stopIfCancelled(); return ownsRound(); },
    });
  } catch (e) {
    if (e instanceof Stop) throw e;
    errors.push(asError(e)); // a store throw must not escape the round (thymer-jira-03f)
  }
}

/** A link of another site is never asked: a key the new site lacks would be bisected in every round (gy9t). @param {import("./store.js").LinkEntry} e @param {string} site */
const onSite = (e, site) => !e.site || e.site === site;

/**
 * Step 6, links: re-query only the marked ones; a still-missing leaf keeps its mark. An entry this
 * round's step 3b just marked (a live entry of `active`) was proved absent already (22s.10).
 * @param {Round} round @param {import("./store.js").LinkEntry[]} allEntries @param {import("./store.js").LinkEntry[]} active
 */
async function recheckMarked(round, allEntries, active) {
  const { jira, store, config, site, session, errors, count, failGlobal, stopIfCancelled } = round;
  const fresh = new Set(active);
  const missing = allEntries.filter((e) => !fresh.has(e) && onSite(e, site) && isMarked(e));
  if (missing.length) {
    /** @type {Map<string, any>} */ const back = new Map();
    /** @param {string[]} keys The step-3 twin with its own leaf semantics — see runKeys above (thymer-jira-x0s). */
    const requery = async (keys) => {
      /** @type {Set<string>} */ const got = new Set();
      try {
        for await (const issue of jira.search(`key in (${keys.join(", ")})`, fieldsFor("minimal", config.template, config.fields), { known: (/** @type {any} */ x) => knownComments(session, x) })) {
          got.add(issue.key);
          back.set(issue.key, issue);
        }
      } catch (e) {
        const kind = e instanceof JiraError ? e.kind : "network";
        if (kind !== "bad-request") {
          await failGlobal(e);
          return;
        }
        if (keys.length === 1) {
          const issue = await askAlone(round, keys[0]); // null means still missing: leave the mark
          if (issue) back.set(keys[0], issue);
          return;
        }
        const half = Math.ceil(keys.length / 2);
        await requery(keys.slice(0, half));
        await requery(keys.slice(half));
        return;
      }
      if ([...got].every((k) => keys.includes(k))) return; // no moved key in this reply: the omitted ones stay marked
      for (const key of keys) {
        if (got.has(key)) continue;
        const issue = await askAlone(round, key);
        if (issue) back.set(key, issue);
      }
    };
    const keys = [...new Set(missing.map((e) => e.key))];
    for (let i = 0; i < keys.length; i += LINK_CHUNK) await requery(keys.slice(i, i + LINK_CHUNK));
    for (const entry of missing) {
      const issue = back.get(entry.key);
      if (!issue) continue;
      await stopIfCancelled();
      try {
        const r = await store.lines.rewrite(entry.line, entry.key, entry.title, linkTitle(issue, config.template));
        if (r === "written") count.written++;
      } catch (e) {
        errors.push(asError(e)); // a store throw must not escape the round (thymer-jira-03f)
      }
    }
  }
}

/**
 * One round. Steps 0-7 of the design; `now` is a clock function so tests can freeze it.
 * @param {{ jira: import("./jira.js").Client, store: any, config: { site: string, template: string, level: string, targets: import("../plugin.js").Target[], fields?: import("./issue.js").LevelFieldSets }, session: import("../plugin.js").Session, now: () => number, reconcile?: boolean }} deps
 * @returns {Promise<{ fetched: number, written: number, halted?: "auth", errors?: unknown[] }>}
 */
export async function refresh({ reconcile = false, ...deps }) {
  const round = await openRound(deps);
  try {
    const marks = await loadWatermarks(round);
    const members = await fetchMembership(round);
    await syncTargets(round, marks, members);
    await upsertMissing(round, marks, members);
    await writeResults(round, marks, members);
    const links = await fetchLinks(round, reconcile, members);
    const unconfirmed = await rewriteLinks(round, round.store.lines.index()); // read now: a line split or joined during the round moved its entry (0ya8)
    await saveLinkWatermark(round, marks, links, unconfirmed);
    await reconcileDaily(round, reconcile, links, members);
    await round.stopIfCancelled(); // a token cleared during the last write must not read as a completed round
    return round.outcome();
  } catch (u) {
    if (u instanceof Stop) return /** @type {any} */ (u.result);
    throw u;
  }
}
