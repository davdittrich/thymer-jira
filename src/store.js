// @ts-check
// The only module that touches collections and records through the Thymer SDK — plugin.js owns
// UI and lifecycle; openStore registers and removes its own data listeners. It owns the hidden "Jira data" collection (state
// and link index), the hidden "Jira tickets" collection (one record per site plus key, its body
// in a description part and a comments part), the line operations Paste and refresh need, and
// the event-maintained caches.
//
// Live facts it honours (docs/probe-results.md P0.8, Stage 0):
//  - a linkobj segment round-trips only as {type:'linkobj', text:{link,title}};
//  - line meta is read through `props` of a freshly fetched line only;
//  - `createRecord` is synchronous and returns the new record's guid.

import { LEVELS, isIssueKey, keysOf, normalizeSite, readStamp, resultSegments } from "./issue.js";

/** Custom marker of this plugin's hidden data collection. */
const DATA_MARKER = "jira_data";
/** Custom marker of the hidden ticket collection (made by the first upsert, discovered at load). */
const TICKETS_MARKER = "jira_tickets";

const LINK_META = "jira.link"; // meta of an index line: JSON {line, page, key, title, level?, off?}
const STATE_META = "jira.state"; // marks the one reserved state line
const MARKER_META = "jira.marker"; // opens one body part of a ticket record: its value is "fields", "description" or "comments"; in a result note it opens the plugin region and its value is "results"
const RESULT_META = "jira.rkey"; // marks one result line of a query note: its value is the ticket key
const TABLE_META = "jira.table"; // on a table line under a results marker: the table is the plugin's, and the value is its signature
const TABLE_KEYS_META = "jira.tablekeys"; // beside it: the ticket keys of the table, space-joined
const ROUND_META = "jira.round";
const RECONCILED_META = "jira.reconciled";
/** @param {string} id */ const wmKey = (id) => `jira.wm.${id}`;
/** @param {string} id */ const fpKey = (id) => `jira.fp.${id}`;
/** @param {string} id */ const behindKey = (id) => `jira.behind.${id}`;

const SELF_WRITE_TTL_MS = 10_000; // long enough to cover a setSegments round trip and its echo
const OWN_ECHO_MS = 5_000; // the created events of a write arrive after it resolved (24 ms for a 200-row table, probe row h5tq)
const EDIT_WINDOW_MS = 1500; // a local edit this fresh means the user owns the line right now

/** One `(line, key)` entry of the link index, mirrored by one line in the "links" record. An off entry was detached by a user title edit: it stays in the map — and survives pruning — but never surfaces (mot). */
/** `level` is the pin of a `!jira KEY LEVEL` line: the level its ticket keeps while the line exists (kvl7.21). @typedef {{ guid: string, line: string, page: string, key: string, title: string, off: boolean, level?: string, site?: string }} LinkEntry */
/** `site` is the normalized host of the link the entry tracks; pins() counts a pin only on the configured site, and an entry without one counts everywhere (kvl7.29). */
/** `sleep` is the hidden-collection rescan wait (1.5 s); tests pass a zero wait (ked). */
/** @typedef {{ getSite?: () => string, onError?: (e: unknown) => void, sleep?: (ms: number) => Promise<void> }} StoreDeps */

/** Lowest first, for the tie-break when two devices made the same thing. @param {string} a @param {string} b */
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** @param {string} line @param {string} key */
const ekey = (line, key) => `${line}|${key}`;
/** Plain segment objects are what the SDK accepts on the wire (P0.8); this only quiets tsc. */
const asSegs = (/** @type {unknown} */ s) => /** @type {PluginLineItemSegment[]} */ (/** @type {unknown} */ (s));
/** The keys of a linkobj under its own URL host, so a link of any site counts; each key names that host (by7.30, 22s.8, kvl7.29). @param {any} s */
const linkedKeys = (s) => {
  const link = s?.type === "linkobj" ? s.text?.link : null;
  try { const host = new URL(link).hostname; return keysOf(s, host).map((k) => ({ ...k, host })); } catch { return []; }
};

/**
 * A map whose entries expire `ttl` ms after they were set: get() answers undefined for an expired
 * entry and drops it, and a set() past 1,000 entries drops every expired one, so lines read back
 * once and never again cannot grow it for the session (zr6, hzp). @param {number} ttl @param {() => number} [now]
 */
export function expiring(ttl, now = Date.now) {
  /** @type {Map<string, { v: any, at: number }>} */ const m = new Map();
  return {
    /** @param {string} k @param {any} v */
    set(k, v) {
      m.set(k, { v, at: now() });
      if (m.size > 1000) for (const [g, e] of m) if (now() - e.at >= ttl) m.delete(g);
    },
    /** @param {string} k */
    get(k) {
      const e = m.get(k);
      if (e && now() - e.at < ttl) return e.v;
      m.delete(k);
      return undefined;
    },
    /** @param {string} k */
    has(k) { return this.get(k) !== undefined; },
    /** @param {string} k */
    delete(k) { m.delete(k); },
    clear() { m.clear(); },
    get size() { return m.size; },
  };
}

/**
 * The one owner of the refresh-write decision table (design "Links", step list): a recent local
 * edit defers — nothing is confirmed written, so the links watermark holds back; a link that is
 * not present on a resolvable line — or whose shown title differs from what the plugin last wrote
 * — detaches; a line that already shows the new title while the index still holds the old one
 * only re-indexes ("indexed": a refused index write, or a reload after one, left the index behind;
 * zwfn); an unchanged title skips; otherwise written. src/store.js and its test fake both
 * call this, so the rules can never drift apart (thymer-jira-rwg). A key the line still links
 * under another site's URL skips: a site change must not drop or mark it (by7.30).
 * @param {{ recentlyEdited: boolean, present: boolean, otherSite?: boolean, shownTitle: string, oldTitle: string, newTitle: string }} o
 * @returns {"written" | "skipped" | "detached" | "deferred" | "indexed"}
 */
export function rewriteAction(o) {
  if (o.recentlyEdited) return "deferred"; // thymer-jira-8nb: a skip here confirmed nothing, so it must not advance the watermark
  if (!o.present && o.otherSite) return "skipped";
  if (o.present && o.shownTitle === o.newTitle && o.shownTitle !== o.oldTitle) return "indexed";
  if (!o.present || o.shownTitle !== o.oldTitle) return "detached";
  return o.shownTitle === o.newTitle ? "skipped" : "written";
}

/**
 * The indexes of one longest increasing run, not necessarily adjacent, of `positions`: the lines a
 * reorder leaves where they are, so it moves as few lines as possible.
 * @param {number[]} positions all different @returns {Set<number>}
 */
function inPlace(positions) {
  /** tails[n] is the index that ends the lowest run of length n+1 so far. @type {number[]} */ const tails = [];
  /** The index before each one in its run. @type {(number | undefined)[]} */ const back = [];
  for (const [i, p] of positions.entries()) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (positions[tails[mid]] < p) lo = mid + 1; else hi = mid; }
    back[i] = tails[lo - 1];
    tails[lo] = i;
  }
  /** @type {Set<number>} */ const run = new Set();
  for (let i = tails.at(-1); i !== undefined; i = back[i]) run.add(i);
  return run;
}

/**
 * Walks up the flat parent chain from `item`, nearest ancestor first; stops at the record root,
 * a missing parent, or a cycle. The one owner of the byGuid chain walk (jhk.48).
 * @param {any} item @param {Map<string, any>} byGuid every item of the record by guid
 * @returns {any[]}
 */
function ancestorsOf(item, byGuid) {
  /** @type {any[]} */ const out = [];
  const seen = new Set([item.guid]);
  let cur = byGuid.get(item.parent_guid);
  while (cur && !seen.has(cur.guid)) { out.push(cur); seen.add(cur.guid); cur = byGuid.get(cur.parent_guid); }
  return out;
}

/**
 * The plugin-owned region of one record: the first top-level line carrying `jira.marker` and
 * every top-level line after it, descendants included. One owner for writeDescription's cut and
 * eligibleForPaste, so neither can act on — or Paste into — what the plugin itself wrote (8fv).
 * A read of a note also returns the lines of a record embedded in it; those are foreign (kvl7.13). They
 * are dropped first: an item whose record guid differs from `recordGuid`, and an item below a transclusion
 * line. An item with no record guid stays (a nested own line may carry none).
 * @param {any[]} all one getLineItems(false) read of a record, display order @param {string} recordGuid
 */
function pluginRegion(all, recordGuid) {
  /** @type {Map<string, any>} */ const raw = new Map(all.map((i) => [i.guid, i]));
  const own = all.filter((i) => (!i.record?.guid || i.record.guid === recordGuid) && !ancestorsOf(i, raw).some((a) => a.type === "transclusion"));
  /** @type {Map<string, any>} */ const byGuid = new Map(own.map((i) => [i.guid, i]));
  // Top level means no parent line in this read. `record` cannot say it: nested lines may carry it too, and listed after the marker they would count as the plugin's own (j6t).
  const topLevel = own.filter((i) => !byGuid.has(i.parent_guid ?? ""));
  const cut = topLevel.findIndex((i) => i.props?.[MARKER_META] != null);
  /** @type {Set<string>} */ const roots = cut < 0 ? new Set() : new Set(topLevel.slice(cut).map((i) => i.guid));
  /** True when `i` is the marker, follows it at top level, or hangs below either. @param {any} i */
  const inRegion = (i) => roots.has(i.guid) || ancestorsOf(i, byGuid).some((a) => roots.has(a.guid));
  /** The direct transclusion children of a line of this snapshot: the one place that spells "embed child of a line". @param {string} lineGuid */
  const embedsOf = (lineGuid) => own.filter((i) => (i.parent_guid ?? "") === lineGuid && i.type === "transclusion");
  /** Each line's parent at the time of the read: a held line can change while a writer awaits. @type {Map<string, string>} */ const parentOf = new Map(own.map((i) => [i.guid, i.parent_guid ?? ""]));
  return { own, byGuid, parentOf, topLevel, cut, marker: cut < 0 ? null : topLevel[cut], roots, inRegion, embedsOf };
}

/**
 * One body part of a ticket record: the top-level line whose `jira.marker` is `name` and the
 * top-level lines after it up to the next marker of any part, descendants included. A line above
 * the first marker, or under another part, belongs to no part of `name`, so a rewrite can never
 * reach it (the part-writer guard).
 * @param {any[]} all one getLineItems(false) read of a record, display order @param {string} name
 */
function partOf(all, name) {
  /** @type {Map<string, any>} */ const byGuid = new Map(all.map((i) => [i.guid, i]));
  const topLevel = all.filter((i) => !byGuid.has(i.parent_guid ?? ""));
  const start = topLevel.findIndex((i) => i.props?.[MARKER_META] === name);
  const next = start < 0 ? -1 : topLevel.findIndex((i, k) => k > start && i.props?.[MARKER_META] != null);
  const own = start < 0 ? [] : topLevel.slice(start, next < 0 ? undefined : next);
  /** @type {Set<string>} */ const roots = new Set(own.map((i) => i.guid));
  /** True when `i` is the marker, a top-level line of the part, or hangs below either. @param {any} i */
  const inPart = (i) => roots.has(i.guid) || ancestorsOf(i, byGuid).some((a) => roots.has(a.guid));
  return { byGuid, topLevel, marker: start < 0 ? null : topLevel[start], last: own.at(-1) ?? null, inPart };
}

/**
 * The current label of one plugin property: fields carry a stable id and prop() resolves only by
 * name, so after a user rename every read and write has to go through the id's label or it
 * silently no-ops (806b). @param {any} conf a collection configuration or null @param {string} id @param {string} fallback
 */
const propName = (conf, id, fallback) => (conf?.fields ?? []).find((/** @type {any} */ f) => f.id === id)?.label || fallback;

/**
 * True for the plugin's own hidden collections — by marker, never by display name (the 0mf rule
 * applied to collections; thymer-jira-lip). @param {any} conf a collection configuration or null
 */
export function isHiddenData(conf) {
  const custom = conf?.custom ?? {};
  return custom[DATA_MARKER] === true || custom[TICKETS_MARKER] === true;
}

/**
 * A record's name, "" when the record is gone: the one record read plugin.js needs outside an
 * opened store (the settings panel can open before the store does). @param {DataAPI} data @param {string} guid
 */
export const recordName = (data, guid) => data.getRecord(guid)?.getName() ?? "";

/**
 * Opens the store: resolves (or makes) the hidden "Jira data" collection and its "state" and
 * "links" records, loads the link index, and registers every listener that keeps it current.
 * The result's `off()` removes all of those listeners — call it when the plugin unloads (dcy).
 * @param {DataAPI} data @param {EventsAPI} events @param {StoreDeps} [deps]
 */
export async function openStore(data, events, deps) {
  const getSite = deps?.getSite ?? (() => "");
  /** Every fire-and-forget dispatch goes through here: a rejection becomes the owner's error line, never an unhandled promise (thymer-jira-nai). */
  const report = deps?.onError ?? (() => {});
  const sleep = deps?.sleep ?? ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const guarded = (/** @type {Promise<unknown>} */ p) => { p.catch((e) => report(e)); };

  /** @type {PluginCollectionAPI | null} */ let dataCol = null;
  /** @type {PluginCollectionAPI | null} */ let ticketsCol = null;
  let ticketsGuid = "";
  /** The find-or-make of the tickets collection in flight or done, shared so concurrent first upserts make one; null asks again. @type {Promise<PluginCollectionAPI> | null} */
  let ticketsReady = null;
  /** @type {Set<string>} guids of every record the plugin owns; their lines are never user lines. */
  const ownRecords = new Set();
  /** Guids of every collection that carries a plugin marker (isHiddenData): winners, losers and ones another device made after load. Their events are hidden events (kvl7.20). @type {Set<string>} */
  const hiddenGuids = new Set();
  /** Guids of collections read and found unmarked: an event of any other unknown guid is classified once (kvl7.20). @type {Set<string>} */
  const plainGuids = new Set();
  /** Jira id (site and key) to the guid of its ticket record, one map per store, the lowest guid winning duplicates: built at load and on reresolve, kept current by the record events of the tickets collection. */
  /** @type {Map<string, string>} */
  const ids = new Map();
  /** Ids a trash, move-out or id change took from the map with no record put back: the next upsert or rows call rebuilds the map once, so a surviving duplicate takes over (l70f). @type {Set<string>} */
  const lostIds = new Set();
  /** Records trashed by an event: a rebuild never maps them (l70f). A getAllRecords call made after the event no longer lists them, on this client or another (probe rows kvl7.23, kvl7.31); a scan whose getAllRecords was already in flight when the event came can still list one, so the guard stays (kvl7.31). @type {Set<string>} */
  const trashedGuids = new Set();

  // ------------------------------------------------------------- hidden collection

  /** Finds or creates the marked hidden collection. Two devices (or two hot-reload pushes)
   * can each make one: the lowest GUID wins and the loser stays for manual cleanup — Thymer
   * offers no programmatic collection delete beyond trashPlugin(), and product code never
   * auto-trashes something that might be user data (thymer-jira-k43). A save that landed
   * seconds ago can still be invisible to this instance's view (sync latency, ~1 s per P0.8),
   * so the scan is retried once before a new collection is made — otherwise rapid re-initialisation
   * mints unbounded duplicates.
   * @param {string} marker @param {string} name @param {boolean} [make] false finds an existing marked collection without ever creating one (thymer-jira-1xb)
   * @returns {Promise<PluginCollectionAPI | null>}
   */
  async function hiddenCollection(marker, name, make = true) {
    /** @returns {Promise<PluginCollectionAPI[]>} */
    const scanSorted = async () => (await data.getAllCollections()).filter((c) => c.getConfiguration()?.custom?.[marker] === true).sort((a, b) => cmpStr(a.getGuid(), b.getGuid()));
    let found = await scanSorted();
    if (!found.length && make) {
      await sleep(1_500); // let an in-flight save become visible
      found = await scanSorted();
    }
    if (!found.length && make) {
      const made = await data.createCollection();
      if (made) {
        const conf = made.getConfiguration();
        if (!(await made.saveConfiguration({ ...conf, name, sidebar_display_mode: { mode: "hidden_completely" }, show_sidebar_items: false, show_cmdpal_items: false, custom: { ...(conf.custom ?? {}), [marker]: true } }))) {
          throw new Error("the hidden Jira collection could not be set up"); // never a silent null that drops every state write (22s.6)
        }
        found = await scanSorted(); // the object made before the save keeps its old configuration
        if (!found.length) { // a scan that missed the save resolves by guid, as recordNamed does (22s.6)
          const fresh = (await data.getAllCollections()).find((c) => c.getGuid() === made.getGuid());
          if (fresh) found = [fresh];
        }
      }
    }
    return found[0] ?? null;
  }

  /** The record named `name` in `col`, lowest GUID first; made on first use.
   * @param {PluginCollectionAPI | null} col @param {string} name @returns {Promise<PluginRecord | null>} */
  async function recordNamed(col, name) {
    if (!col) return null;
    /** @returns {Promise<PluginRecord[]>} */
    const scan = () => col.getAllRecords().then((all) => all.filter((r) => r.getName() === name));
    let found = (await scan()).sort((a, b) => cmpStr(a.guid, b.guid));
    if (!found.length) {
      const guid = col.createRecord(name); // synchronous; the re-scan still decides when another device made one first
      if (guid) found = (await scan()).sort((a, b) => cmpStr(a.guid, b.guid));
      if (!found.length && guid) {
        const made = data.getRecord(guid);
        if (made) found = [made];
      }
    }
    return found[0] ?? null;
  }

  /** Resolves the data collection, its records and the ticket collection's records. */
  async function resolveCollections() {
    dataCol = await hiddenCollection(DATA_MARKER, "Jira data");
    // The record caches go in the same synchronous step as the swap: a read during a reload never
    // caches the old collection's records for the session (klh). ownRecords only grows: a stale
    // plugin guid can never be a user line, and clearing it would open plugin lines to Paste meanwhile.
    stateRec = null;
    linksRec = null;
    for (const rec of [await getStateRec(), await getLinksRec()]) if (rec) ownRecords.add(rec.guid);
    // Found-only at load: the first upsert makes the tickets collection (jira.md File 12, thymer-jira-1xb).
    ticketsReady = null;
    ticketsCol = await hiddenCollection(TICKETS_MARKER, "Jira tickets", false);
    await scanHidden();
    await scanTickets();
  }

  /**
   * The one scan of every collection: each one with a plugin marker is plugin data, winner or loser
   * (hiddenCollection leaves the loser of a duplicate). Its guid hides its events and its records
   * are plugin-owned, whatever their lines hold (kvl7.20).
   */
  async function scanHidden() {
    if (dataCol) hiddenGuids.add(dataCol.getGuid()); // a save a scan missed still counts (22s.6)
    for (const c of await data.getAllCollections()) {
      const guid = c.getGuid();
      if (!isHiddenData(c.getConfiguration())) { plainGuids.add(guid); continue; }
      hiddenGuids.add(guid);
      for (const r of await c.getAllRecords()) ownRecords.add(r.guid);
    }
  }

  /**
   * The one scan of the tickets collection, at load, on reresolve and after the collection is made:
   * every record is plugin-owned and indexed by its Jira id, the lowest guid winning duplicates.
   * The guid is set before the read, so record events of the collection are hidden events at once.
   */
  async function scanTickets() {
    ticketsGuid = ticketsCol?.getGuid() ?? "";
    const col = ticketsCol;
    const all = col ? await col.getAllRecords() : [];
    const idName = ticketProp("jira_id", "Jira id"); // read once after the await: the loop below is synchronous
    ids.clear(); // a trashed record leaves the map on the next scan
    for (const r of all) {
      ownRecords.add(r.guid);
      if (trashedGuids.has(r.guid)) continue;
      const id = r.prop(idName)?.text();
      const prev = id ? ids.get(id) : undefined;
      if (id && (!prev || cmpStr(r.guid, prev) < 0)) ids.set(id, r.guid);
    }
  }

  // ------------------------------------------------------------- state

  /**
   * A record lookup is kept only once it found the record: a null or a failure is asked again on
   * the next call instead of disabling state or links for the session (kr0).
   * @param {Promise<PluginRecord | null>} p @param {() => void} forget @returns {Promise<PluginRecord | null>}
   */
  const keepFound = (p, forget) => p.then((rec) => { if (!rec) forget(); return rec; }, (e) => { forget(); throw e; });

  /** @type {Promise<PluginRecord | null> | null} */ let stateRec = null;
  const getStateRec = () => (stateRec ??= keepFound(recordNamed(dataCol, "state"), () => (stateRec = null)));

  /** The lowest-GUID state line of `rec`: the one line every reader and writer agrees on when two
   * devices or two concurrent first writes made one each (22s.1).
   * @param {PluginLineItem[]} items @param {PluginRecord} rec @returns {PluginLineItem | null} */
  const canonicalState = (items, rec) =>
    items.filter((l) => l.record.guid === rec.guid && l.props?.[STATE_META] != null).sort((a, b) => cmpStr(a.guid, b.guid))[0] ?? null;

  /** The find-or-create in flight, shared so concurrent first writes make one line; the handle itself is never cached (pgq). @type {Promise<PluginLineItem | null> | null} */
  let pendingState = null;
  /** The one reserved line of the state record; every value lives on it as line meta.
   * @returns {Promise<PluginLineItem | null>} */
  const stateLine = () => (pendingState ??= (async () => {
    const rec = await getStateRec();
    if (!rec) return null;
    const found = canonicalState(await rec.getLineItems(false), rec);
    if (found) return found;
    const made = await rec.createLineItem(null, null, "text", asSegs([{ type: "text", text: "state" }]), { [STATE_META]: "1" });
    if (!made) return null;
    return (await data.getLineItem(made.guid)) ?? made;
  })().finally(() => { pendingState = null; }));

  /** Every `jira.*` meta of the canonical state line, read live. @returns {Promise<Record<string, unknown>>} */
  async function readState() {
    const rec = await getStateRec();
    /** @type {Record<string, unknown>} */ const out = {};
    if (!rec) return out;
    const line = canonicalState(await rec.getLineItems(false), rec);
    for (const [k, v] of Object.entries(line?.props ?? {})) if (k.startsWith("jira.") && v != null) out[k] = v;
    return out;
  }

  /** Writes `props` on the state line in one call, so a pair such as a watermark and its fingerprint never lands half (765); null deletes a key. @param {Record<string, string | number | null>} props */
  async function setStateMetas(props) {
    const line = await stateLine();
    if (!line) return false;
    return line.setMetaProperties(props);
  }
  /** @param {string} meta @param {string | number | null} value */
  const setStateMeta = (meta, value) => setStateMetas({ [meta]: value });

  /** @param {unknown} v */
  const numOrNull = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

  const state = {
    /** The shared round start time, or null when no round ran yet. */
    getRound: async () => numOrNull((await readState())[ROUND_META]),
    /** @param {number} ms */
    setRound: (/** @type {number} */ ms) => setStateMeta(ROUND_META, ms),
    /** The watermark and fingerprint of one query id (`"links"` for the link batch), and `behind` when its lines are not written yet: the time to start the next batch from (ms, 0 means from the start).
     * @param {string} id */
    getWatermark: async (id) => {
      const s = await readState();
      const wm = numOrNull(s[wmKey(id)]);
      const fp = typeof s[fpKey(id)] === "string" ? /** @type {string} */ (s[fpKey(id)]) : null;
      const behind = numOrNull(s[behindKey(id)]);
      return wm == null && fp == null ? null : { wm, fp, ...(behind == null ? {} : { behind }) };
    },
    /** @param {string} id @param {number | null} wm @param {string | null} [fp] @param {number | null} [behind] */
    setWatermark: (id, wm, fp = null, behind = null) => setStateMetas({ [wmKey(id)]: wm, [fpKey(id)]: fp, [behindKey(id)]: behind }),
    getReconciled: async () => numOrNull((await readState())[RECONCILED_META]),
    /** @param {number} ms */
    setReconciled: (/** @type {number} */ ms) => setStateMeta(RECONCILED_META, ms),
  };

  // ------------------------------------------------------------- link index

  /** `"line|key"` to its entry; kept current by the listeners below and rebuilt on 'reload'. */
  const entries = new Map();
  /** line guid to the segments this plugin last wrote, so its own writes do not count as edits. */
  const selfWrites = expiring(SELF_WRITE_TTL_MS);
  /** line guids a user edited on this device in the last 1.5 s. */
  const recentEdits = expiring(EDIT_WINDOW_MS);
  /** ticket key to the entry dropped last: Enter and Backspace take a link off one line and put it on another (0ya8). */
  const dropped = expiring(EDIT_WINDOW_MS);
  /** "line|key" of each moved link being indexed, so a second event of the same tick makes no second index line. */
  const attaching = new Set();

  /** @type {Promise<PluginRecord | null> | null} */ let linksRec = null;
  const getLinksRec = () => (linksRec ??= keepFound(recordNamed(dataCol, "links"), () => (linksRec = null)));

  /**
   * @param {string} guid the index line's guid
   * @param {PluginLineItemProps | null | undefined} props
   * @returns {LinkEntry | null}
   */
  function entryFrom(guid, props) {
    const raw = props?.[LINK_META];
    if (typeof raw !== "string") return null;
    /** @type {any} */ let v;
    try { v = JSON.parse(raw); } catch { return null; }
    if (!v || typeof v.line !== "string" || !isIssueKey(v.key)) return null; // the key goes into JQL unquoted (by7.9)
    return { guid, line: v.line, page: typeof v.page === "string" ? v.page : "", key: v.key, title: typeof v.title === "string" ? v.title : "", off: v.off === true, ...(LEVELS.includes(v.level) ? { level: v.level } : {}), ...(typeof v.site === "string" && v.site ? { site: v.site } : {}) }; // off, level and site ride in the meta, so reload and other devices keep them (mot, kvl7.21)
  }

  /** The one builder of an index line's meta, for add and patchEntry: off, level and site are written only when set. @param {Omit<LinkEntry, "guid">} e */
  const metaOf = (e) => JSON.stringify({ line: e.line, page: e.page, key: e.key, title: e.title, ...(e.level ? { level: e.level } : {}), ...(e.site ? { site: e.site } : {}), ...(e.off ? { off: true } : {}) });

  /** The map a running rebuildIndex fills; null marks a drop. Every entries write lands there too, so the swap loses none (klh). @type {Map<string, LinkEntry | null> | null} */
  let building = null;
  /** The one writer of an entry, in-place edits included (klh). @param {LinkEntry} e */
  const putEntry = (e) => { entries.set(ekey(e.line, e.key), e); building?.set(ekey(e.line, e.key), e); };
  /** The one remover of an entry (klh). @param {LinkEntry} e */
  const dropEntry = (e) => { entries.delete(ekey(e.line, e.key)); building?.set(ekey(e.line, e.key), null); if (!e.off) dropped.set(e.key, e); };

  /** The entry a link on an untracked line came from: the same title, so a link the user titled by hand is none. The dropped one first, or the pin of another line would be taken. @param {string} key @param {string} title @returns {LinkEntry | undefined} */
  const sourceOf = (key, title) => [dropped.get(key), ...entries.values()].find((e) => e && !e.off && e.key === key && e.title === title);

  /** Loads every index line of the "links" record, then swaps it in at once: the index is never empty while the read runs (klh). */
  async function rebuildIndex() {
    /** @type {Map<string, LinkEntry | null>} */ const next = new Map();
    building = next;
    try {
      const rec = await getLinksRec();
      for (const l of rec ? await rec.getLineItems(false) : []) {
        const e = entryFrom(l.guid, l.props);
        if (e && !next.has(ekey(e.line, e.key))) next.set(ekey(e.line, e.key), e); // an event during the read is newer than it
      }
      entries.clear();
      for (const [k, e] of next) if (e) entries.set(k, e);
    } finally {
      if (building === next) building = null;
    }
  }

  /** Writes or refreshes one index line for `(line, key)`; a no-op when the line is gone.
   * `level` pins the ticket's level to this line; without one the entry keeps the pin it has, so a move, rewrite or re-index never drops it (kvl7.21).
   * @param {string} lineGuid @param {string} key @param {string} title @param {string} [level] */
  async function add(lineGuid, key, title, level) {
    const line = await data.getLineItem(lineGuid);
    if (!line) return false;
    const page = line.record?.guid ?? "";
    const existing = entries.get(ekey(lineGuid, key));
    const pin = level ?? existing?.level;
    const site = existing ? existing.site : normalizeSite(getSite()); // a legacy entry is never stamped: it could be of another site (kvl7.29)
    const meta = metaOf({ line: lineGuid, page, key, title, off: false, level: pin, site }); // off is not written: a fresh add clears it on disk…
    if (existing?.guid) {
      const l = await data.getLineItem(existing.guid);
      if (l) {
        if (!(await l.setMetaProperty(LINK_META, meta))) { // memory keeps the disk's title: the next round sees the lag and re-indexes ("indexed", zwfn)…
          existing.page = page; // …but names the page the line is on, for holdsJiraData and the trash handler; the next add() rewrites the disk page (z6oh)
          putEntry(existing);
          return false;
        }
        existing.title = title;
        existing.page = page;
        existing.off = false; // …and in memory (mot)
        if (pin) existing.level = pin;
        putEntry(existing);
        return true;
      }
    }
    const rec = await getLinksRec();
    if (!rec) return false;
    const made = await rec.createLineItem(null, null, "text", asSegs([{ type: "text", text: key }]), { [LINK_META]: meta });
    if (!made) return false;
    putEntry({ guid: made.guid, line: lineGuid, page, key, title, off: false, ...(pin ? { level: pin } : {}), ...(site ? { site } : {}) });
    return true;
  }

  /** Changes the off flag, the level or the site of one entry and rewrites its meta through metaOf. A write the SDK did not confirm puts the old values back in memory, so the next round retries. @param {LinkEntry} entry @param {{ off?: boolean, level?: string | undefined, site?: string }} patch @returns {Promise<boolean>} */
  async function patchEntry(entry, patch) {
    const before = { off: entry.off, level: entry.level, site: entry.site };
    /** @param {{ off?: boolean, level?: string | undefined, site?: string | undefined }} v */
    const apply = (v) => { Object.assign(entry, v); if (entry.level === undefined) delete entry.level; if (entry.site === undefined) delete entry.site; putEntry(entry); };
    apply(patch);
    const l = entry.guid ? await data.getLineItem(entry.guid) : null;
    if (!l || (await l.setMetaProperty(LINK_META, metaOf(entry)))) return true;
    apply(before); // the change never reached the disk
    return false;
  }

  /** Drops one index entry and its line. A delete the SDK did not confirm puts the entry back in memory, so the index matches the disk and the next round retries (same rule as patchEntry). @param {LinkEntry} entry @returns {Promise<boolean>} */
  async function removeOne(entry) {
    dropEntry(entry);
    const l = entry.guid ? await data.getLineItem(entry.guid) : null;
    if (!l || (await l.delete())) return true;
    putEntry(entry);
    return false;
  }

  /** Runs removeOne on every match, never stopping early. @param {(e: LinkEntry) => boolean} drop @returns {Promise<boolean>} true only when every removeOne did */
  async function removeWhere(drop) {
    let ok = true;
    for (const e of [...entries.values()]) if (drop(e) && !(await removeOne(e))) ok = false;
    return ok;
  }

  /** The trash of a record: a link whose line now lives on another record is re-indexed to that page (a reload can bring a stale disk page back); every other entry of the page goes (z6oh). @param {string} recordGuid @returns {Promise<boolean>} */
  async function dropTrashedPage(recordGuid) {
    let ok = true;
    for (const e of [...entries.values()]) {
      if (e.off || e.page !== recordGuid) continue;
      const line = await data.getLineItem(e.line);
      const now = line?.record?.guid;
      if (now && now !== recordGuid) { if (!(await add(e.line, e.key, e.title))) ok = false; } // a refused write keeps the entry; the next trash checks again
      else if (!(await removeOne(e))) ok = false;
    }
    return ok;
  }

  /** The whole index, for the active-page check and refresh; off entries stay out. The array is
   * new but its entries are live: refresh relies on a rewrite updating their titles in place (22s.10). @returns {LinkEntry[]} */
  const index = () => [...entries.values()].filter((e) => !e.off);

  /**
   * True when Paste may act on the line: not one of this plugin's own records, not below
   * a description marker and not inside the record's plugin-written region (8fv). @param {string} lineGuid
   */
  async function eligibleForPaste(lineGuid) {
    const line = await data.getLineItem(lineGuid);
    if (!line || ownRecords.has(line.record?.guid ?? "")) return false;
    const { ancestors } = await line.getTreeContext();
    if (ancestors.some((a) => a.props?.[MARKER_META] != null)) return false;
    const rec = data.getRecord(line.record?.guid ?? "");
    if (!rec) return true;
    // The line's root decides: a top-level sibling of the marker carries no marker ancestor itself.
    const region = pluginRegion(await rec.getLineItems(false), line.record?.guid ?? "");
    return !region.roots.has((ancestors.at(-1) ?? line).guid);
  }

  /** The line's current segments, fresh from the SDK; null when the line is gone. @param {string} lineGuid */
  async function readSegments(lineGuid) {
    const line = await data.getLineItem(lineGuid);
    return line && Array.isArray(line.segments) ? [...line.segments] : null;
  }

  /**
   * Writes the whole segment list once, marking it as this plugin's own write so Paste and
   * `recentlyEdited` ignore its echo. Returns false without writing when the line is gone or its
   * segments no longer equal `expected`, the read the write was derived from: a concurrent user
   * edit is never overwritten (by7.2).
   * @param {string} lineGuid @param {unknown} segments @param {unknown} expected
   */
  async function replaceSegments(lineGuid, segments, expected) {
    const line = await data.getLineItem(lineGuid);
    if (!line || JSON.stringify(line.segments) !== JSON.stringify(expected)) return false;
    selfWrites.set(lineGuid, JSON.stringify(segments)); // no await until setSegments: a deferred write leaves no entry
    return line.setSegments(asSegs(segments));
  }

  /**
   * The one writer of a line command's text (kvl7.18): `text` becomes the line's only text segment,
   * through replaceSegments so the echo is a self write. A line of the plugin's own records or
   * region, a gone line or a line edited meanwhile is refused with false. `expected` is the caller's
   * own read of the line, taken when it chose the text: the compare then covers the time since that
   * read. Without it the read is taken now, which covers only the write itself.
   * @param {string} lineGuid @param {string} text @param {any[]} [expected] @returns {Promise<boolean>}
   */
  async function write(lineGuid, text, expected) {
    if (!(await eligibleForPaste(lineGuid))) return false;
    const read = expected ?? (await readSegments(lineGuid));
    return read !== null && Boolean(await replaceSegments(lineGuid, [{ type: "text", text }], read));
  }

  /**
   * Makes one text line right after `lineGuid`, under the same parent, and marks its segments as
   * this plugin's own write (kvl7.14). The one line writer of the Embed command: a write that is
   * refused gives null. @param {string} lineGuid @param {unknown} segments
   * @returns {Promise<PluginLineItem | null>} the new line's handle, null when the line is gone or the write failed
   */
  async function insertAfter(lineGuid, segments) {
    const line = await data.getLineItem(lineGuid);
    const rec = line ? data.getRecord(line.record?.guid ?? "") : null;
    if (!line || !rec) return null;
    const parent = line.parent_guid ? await data.getLineItem(line.parent_guid) : null;
    if (line.parent_guid && !parent) return null; // a gone parent would put the line at the top level
    const made = await rec.createLineItem(parent, line, "text", asSegs(segments), null);
    if (made) selfWrites.set(made.guid, JSON.stringify(segments));
    return made;
  }

  /**
   * True while a write by this plugin is still echoing back as an event. A line in ownLines is one
   * whatever its segments are. Else the entry must be fresh
   * AND the segments must still equal what was written — a second key typed within the TTL changes
   * the line, and that is a user edit again, never a self write (90c). Expired entries go.
   * @param {string} lineGuid @param {any[]} segments the line's current segments
   */
  function isSelfWrite(lineGuid, segments) {
    if (ownLines.has(lineGuid)) return true;
    const sig = selfWrites.get(lineGuid);
    return sig !== undefined && JSON.stringify(segments) === sig;
  }

  /** record guids results.writeTable inserted a table into in the last 5 s. */
  const tableWrites = expiring(OWN_ECHO_MS);
  /** "record|after" of each result or marker line about to be made, after empty for none. A single create takes milliseconds, so no renewal. */
  const ownPlaces = expiring(OWN_ECHO_MS);
  /** The lines isOwnWrite named: Thymer sends an updated event with segments right after each created one, and it names only the line (probe row ltg9). */
  const ownLines = expiring(OWN_ECHO_MS);
  /** @param {PluginRecord} rec @param {{ guid: string } | null} after */
  const announce = (rec, after) => ownPlaces.set(`${rec.guid}|${after?.guid ?? ""}`, true);
  /**
   * True for the created event of a line this plugin just made. A table write (kvl7.25): a part of the
   * table itself, or a line whose parent is a cell, which only a cell's guid with its hyphen tells without
   * a read. An event carries no more, so a line the user types in a cell of that note within the 5 s counts
   * too. A result or marker line: its announced place, which the first match uses up, so a line the user
   * makes there later is the user's.
   * @param {{ lineItemGuid?: string | null, recordGuid?: string | null, parentGuid?: string | null, afterGuid?: string | null, type?: string | null }} ev
   */
  const isOwnWrite = (ev) => {
    const place = `${ev.recordGuid}|${ev.afterGuid ?? ""}`;
    const inTable = tableWrites.has(ev.recordGuid ?? "") && (Boolean(ev.parentGuid?.includes("-")) || Boolean(ev.type?.startsWith("table")));
    if (!inTable && !ownPlaces.has(place)) return false;
    if (!inTable) ownPlaces.delete(place);
    if (ev.lineItemGuid) ownLines.set(ev.lineItemGuid, true);
    return true;
  };

  /** True when this device saw a user edit on the line in the last 1.5 s; expired entries go. @param {string} lineGuid */
  const recentlyEdited = (lineGuid) => recentEdits.get(lineGuid) !== undefined;

  /**
   * Refresh write for one link: rewriteAction() above owns the decision table; this only feeds it
   * the SDK facts and performs what it decided. "deferred" confirms nothing was written — a recent
   * local edit or a failed segment write — so refresh must hold the links watermark back (8nb).
   * @param {string} lineGuid @param {string} key @param {string} oldTitle @param {string} newTitle
   * @returns {Promise<"written" | "skipped" | "detached" | "deferred">}
   */
  async function rewrite(lineGuid, key, oldTitle, newTitle) {
    const edited = recentlyEdited(lineGuid);
    const read = edited ? null : await readSegments(lineGuid); // a recent edit neither reads nor detaches
    const site = getSite();
    const current = read ?? [];
    // One key may sit in several linkobjs of the same line (a bare key and its URL): all are refreshed, none left stale (a35f/a169).
    /** @type {number[]} */ const idxs = [];
    for (let i = 0; i < current.length; i++) { const s = /** @type {any} */ (current[i]); if (s.type === "linkobj" && keysOf(s, site).some((k) => k.key === key)) idxs.push(i); }
    const shownTitles = idxs.map((i) => /** @type {any} */ (current[i]).text);
    // The tracked title is oldTitle when any link of the key still shows it; otherwise the first one's.
    const shownTitle = shownTitles.some((t) => typeof t?.title === "string" && t.title === oldTitle) ? oldTitle : typeof shownTitles[0]?.title === "string" ? shownTitles[0].title : "";
    const otherSite = idxs.length === 0 && current.some((s) => linkedKeys(s).some((k) => k.key === key));
    const action = rewriteAction({ recentlyEdited: edited, present: idxs.length > 0, otherSite, shownTitle, oldTitle, newTitle });
    if (action === "detached") {
      // A link that left the line goes for good; one still present under a user-edited title is
      // kept as off, so undelete, re-index and reload never re-attach it or overwrite its title (mot).
      const e = entries.get(ekey(lineGuid, key));
      if (idxs.length === 0) { if (!(await removeWhere((x) => x.line === lineGuid && x.key === key))) return "deferred"; } // an unconfirmed delete keeps the entry; the next round retries (1mf7)
      else if (e && !(await patchEntry(e, { off: true }))) return "deferred"; // off: index() and re-indexing skip it
      return "detached";
    }
    if (action === "indexed") return (await add(lineGuid, key, newTitle)) ? "written" : "deferred"; // the line is current; only the index write is (re)done
    if (action !== "written") return action; // "skipped" or "deferred": neither reads nor writes (22s.2)
    const next = [...current];
    for (const i of idxs) {
      const cur = /** @type {any} */ (current[i]).text;
      if (typeof cur?.title === "string" && cur.title !== oldTitle) continue; // a user-renamed link on the same line keeps its title (a35f)
      next[i] = { type: "linkobj", text: { ...cur, title: newTitle } };
    }
    // Through replaceSegments, so the echo counts as this plugin's own write and not a user edit (28f).
    if (!(await replaceSegments(lineGuid, next, read))) return "deferred"; // an unconfirmed or overtaken write is never reported as written (8nb, by7.2)
    if (!(await add(lineGuid, key, newTitle))) return "deferred"; // the link is written; the unconfirmed index holds the watermark back
    return "written";
  }

  /** The keys of every entry, off ones too: index() drops those, but a detached link still names its ticket (kvl7.9). */
  const namedKeys = () => new Set([...entries.values()].map((e) => e.key));
  /** False while a rebuild of the index or a reload runs: the entries are then not the whole truth, so nothing is trashed by them (kvl7.9). */
  const settled = () => building === null && !resolving;

  /** The pinned levels of every key, from all entries, off ones too (index() drops those): a level(key) reads these. A pin counts only when its entry's link site is the configured one; an entry without a site is a legacy one and counts (kvl7.29). @returns {Map<string, string[]>} */
  const pins = () => {
    /** @type {Map<string, string[]>} */ const out = new Map();
    const here = normalizeSite(getSite());
    for (const e of entries.values()) if (e.level && (!e.site || e.site === here)) out.set(e.key, [...(out.get(e.key) ?? []), e.level]);
    return out;
  };

  const lines = { index, add, pins, eligibleForPaste, readSegments, replaceSegments, write, insertAfter, isSelfWrite, isOwnWrite, rewrite, namedKeys, settled, isHidden: (/** @type {string | null} */ g) => isHiddenEvent(g) };

  // ------------------------------------------------------------- ticket records

  /** The body parts of a ticket record, top to bottom, and the text of each part's marker line. */
  const PART_ORDER = /** @type {const} */ (["fields", "description", "comments"]);
  const MARKER_TEXTS = { fields: "— Jira fields (updated by the plugin) —", description: "— Jira description (updated by the plugin) —", comments: "— Jira comments (updated by the plugin) —" };

  /** The ticket properties; ids are stable so two devices never double a property. Every other value lives in the body parts (kvl7.22). */
  const TICKET_FIELDS = [
    { id: "jira_id", label: "Jira id", type: "text" },
    { id: "key", label: "Key", type: "text" },
    { id: "jira_hash", label: "Jira hash", type: "text" },
  ].map((f) => /** @type {Record<string, any>} */ ({ icon: "", many: false, read_only: false, active: true, ...f }));

  /**
   * The one rule of a ticket's identity: the normalised site, a slash and the key. A site switch
   * makes a new record and never rewrites the old site's (6bm4). @param {string} key
   */
  const ticketId = (key) => `${normalizeSite(getSite())}/${key}`;

  /** The property's current label under a possible user rename, read from the live collection at each use (806b). @param {string} id @param {string} fallback */
  function ticketProp(id, fallback) {
    return propName(ticketsCol?.getConfiguration() ?? null, id, fallback);
  }

  /**
   * Adds the ticket fields the collection lacks, matched by id then by label; an existing property
   * of another type is an error, never a silent overwrite. `conf.views` stays untouched.
   * @param {PluginCollectionAPI} col
   * @returns {Promise<PluginCollectionAPI | null>} a fresh handle when something was saved
   */
  async function provision(col) {
    const conf = col.getConfiguration();
    /** @type {Array<Record<string, any>>} */ const fields = [...(conf.fields ?? [])];
    let changed = false;
    for (const spec of TICKET_FIELDS) {
      const have = fields.find((f) => f.id === spec.id) ?? fields.find((f) => f.label === spec.label);
      if (have) {
        if (have.type !== spec.type) throw new Error(`the "${spec.label}" property has an incompatible type`);
        continue;
      }
      fields.push(spec);
      changed = true;
    }
    if (!changed) return null;
    if (!(await col.saveConfiguration({ ...conf, fields: /** @type {PropertyField[]} */ (/** @type {unknown} */ (fields)) }))) throw new Error("the collection properties could not be saved");
    return (await data.getAllCollections()).find((c) => c.getGuid() === col.getGuid()) ?? null; // the saved object keeps its old configuration (thymer.js:143)
  }

  /** Finds or makes the tickets collection, adds its fields and reads its records; once per load, shared by every first upsert. */
  const ensureTickets = () => (ticketsReady ??= (async () => {
    let col = await hiddenCollection(TICKETS_MARKER, "Jira tickets"); // made lazily by the first upsert (jira.md File 12)
    if (!col) throw new Error("the tickets collection is not available"); // stamping a record that cannot be written would skip its body for good (by7.17)
    ticketsGuid = col.getGuid(); // before the first write: its record events are hidden events from here on
    hiddenGuids.add(ticketsGuid); // this device's own first upsert: no scan runs between here and the first event (kvl7.20)
    col = (await provision(col)) ?? col;
    ticketsCol = col;
    await scanTickets();
    return col;
  })().catch((e) => { ticketsReady = null; throw e; }));

  /**
   * Deletes the given items deepest-first, each through a freshly refetched handle: delete()
   * on a created or long-held object resolves without removing anything (recorded SDK fact,
   * inspected live 2026-12-16), and there is no child enumeration — item.children does not
   * exist. Depth comes from the flat parent_guid chain in byGuid.
   * @param {any[]} items @param {Map<string, any>} byGuid every item of the record by guid
   */
  const deleteSubtrees = async (items, byGuid) => {
    // Placement is read before any await: a line the user moved meanwhile is theirs now (by7.1). A nested item may carry no record guid, so only a guid the snapshot had is compared. The whole ancestor chain is compared, so a child whose parent moved out is kept (fadb).
    const placed = items.map((i) => ({ i, chain: ancestorsOf(i, byGuid).map((a) => a.guid) }));
    for (const { i, chain } of placed.sort((a, b) => b.chain.length - a.chain.length)) {
      const parent = i.parent_guid ?? "", recGuid = i.record?.guid;
      const fresh = await data.getLineItem(i.guid);
      if (!fresh || (fresh.parent_guid ?? "") !== parent || (recGuid && fresh.record?.guid !== recGuid)) continue;
      const now = (await fresh.getTreeContext()).ancestors.map((/** @type {any} */ a) => a.guid);
      if (now.length !== chain.length || now.some((/** @type {string} */ g, /** @type {number} */ k) => g !== chain[k])) continue;
      if (!(await fresh.delete())) throw new Error("a plugin line could not be deleted"); // a silent no-op would double the body under a new stamp (by7.3)
    }
  };

  /**
   * Rewrites one body part of a ticket record: the marker line opens the part (`jira.marker` is the
   * part's name) and is made when absent and the markdown non-empty; the markdown goes in after the
   * marker first, then only the lines of this part that the snapshot held are deleted, so another
   * part, a stray line and a line moved out meanwhile stay (by7.1, by7.3). A new marker goes after the
   * last top-level line of the nearest earlier part that exists, or first in the record when none does,
   * so the parts keep the order of PART_ORDER: fields, description, comments.
   * @param {PluginRecord} rec @param {typeof PART_ORDER[number]} name @param {string} md
   */
  async function writePart(rec, name, md) {
    let all = await rec.getLineItems(false);
    let part = partOf(all, name);
    if (!part.marker) {
      if (!md) return; // absent and empty: no marker, nothing written
      const afterItem = PART_ORDER.slice(0, PART_ORDER.indexOf(name)).reverse().map((n) => partOf(all, n).last).find(Boolean) ?? null;
      const made = await rec.createLineItem(null, afterItem, "text", asSegs([{ type: "text", text: MARKER_TEXTS[name] }]), { [MARKER_META]: name });
      if (!made) throw new Error(`the ${name} marker line was not created`);
      // A fresh line is not in the record's list view right away (observed live 2026-12-16):
      // poll briefly rather than anchoring on the created handle or minting a second marker.
      for (let w = 0; w < 12 && !part.marker; w++) {
        all = await rec.getLineItems(false);
        part = partOf(all, name);
        if (!part.marker) await sleep(750);
      }
      if (!part.marker) throw new Error(`the ${name} marker line never became visible within 9 s`);
    }
    // Insert first, delete the snapshot's lines after: a failed insert keeps the old body (by7.3).
    // A failed insert must reject upsert: the stamp is written only after this returns (53o).
    if (md && !(await rec.insertFromMarkdown(md, null, part.marker))) throw new Error(`the ${name} markdown was not written`);
    // Delete only what is still in the part on a re-read: a line the user moved out since the snapshot stays (by7.1).
    const now = partOf(await rec.getLineItems(false), name);
    const gone = all.filter((i) => i.guid !== part.marker.guid && part.inPart(i)).map((i) => now.byGuid.get(i.guid)).filter((i) => i && now.inPart(i));
    await deleteSubtrees(gone, now.byGuid);
  }

  /** The ids that were orphans in the last orphan pass, for its two-pass grace; per device, a reload restarts the count (kvl7.9). @type {Set<string>} */
  let orphanSeen = new Set();

  const tickets = {
    /** The current site's stored rows one plan compares against: only whole issue keys. */
    rows: async () => {
      await refreshIds();
      const prefix = ticketId("");
      const hashName = ticketProp("jira_hash", "Jira hash"); // read once: the loop below is synchronous
      /** @type {Array<{ key: string, hash: string, parts: { description?: string, comments?: string }, level?: "minimal" | "extended" | "complete", setId: string }>} */ const out = [];
      for (const [id, guid] of ids) {
        const key = id.slice(prefix.length);
        // the key goes into JQL unquoted, so anything but a whole issue key stays out
        if (!id.startsWith(prefix) || !isIssueKey(key)) continue;
        out.push({ key, ...readStamp(data.getRecord(guid)?.prop(hashName)?.text()) });
      }
      return out;
    },
    /**
     * Creates or updates the one record of a site plus key. A body part is written only when
     * `rendered` has its markdown. The stamp is written
     * LAST, only after every part write succeeded: a failed write throws with the old stamp intact,
     * so plan() redoes the issue instead of skipping it on a half-written record (53o).
     * @param {any} issue @param {{ hash: string, stamp?: string, summary: string }} own @param {Record<string, string>} rendered
     */
    upsert: async (issue, own, rendered) => {
      await ensureTickets();
      await refreshIds();
      const id = ticketId(issue.key);
      // provision's save in ensureTickets invalidates handles fetched before it — their getLineItems reads a dead mirror (thymer-jira-ard). So the record is fetched after it.
      let rec = ids.has(id) ? data.getRecord(/** @type {string} */ (ids.get(id))) : null;
      if (!rec) {
        const guid = /** @type {PluginCollectionAPI} */ (ticketsCol).createRecord(issue.key); // synchronous; the title prop is set below
        if (!guid) throw new Error(`the record for ${issue.key} was not created`);
        rec = data.getRecord(guid);
        if (!rec) throw new Error(`the record for ${issue.key} vanished after creation`);
        ids.set(id, guid); // lookup and set share one synchronous step, so concurrent upserts make one record
        ownRecords.add(guid);
      }
      /** @param {string} fieldId @param {string} label @param {string | null} v */
      const set = (fieldId, label, v) => rec.prop(ticketProp(fieldId, label))?.set(v);
      set("jira_id", "Jira id", id);
      set("key", "Key", issue.key);
      rec.prop("title")?.set(own.summary);
      if (typeof rendered.fieldsMd === "string") await writePart(rec, "fields", rendered.fieldsMd);
      if (typeof rendered.descriptionMd === "string") await writePart(rec, "description", rendered.descriptionMd);
      if (typeof rendered.commentsMd === "string") await writePart(rec, "comments", rendered.commentsMd);
      set("jira_hash", "Jira hash", own.stamp ?? own.hash); // 53o: only after every part write succeeded
      return true;
    },
    /** The record guid of a key on the current site, or null. @param {string} key */
    guidOf: (key) => ids.get(ticketId(key)) ?? null,
    /**
     * The daily orphan pass (kvl7.9): trashes a ticket record that no link-index entry (off ones too), no
     * result-note region key of this round, no upsert of this round for a target and no reference names.
     * A record goes only when its id was an orphan in the previous pass too, at most `max` trash calls
     * per pass, one at a time, and the round lock, the settled index, the entries and a getBackReferences
     * of kind "line" (a ref or an embed in any live note) are checked right before each one. A trash whose
     * record.updated event never took the id out of the map stays a candidate and is tried again next pass. The caller owns the gates of the round (a Stop, a failed read, linkAborted).
     * @param {{ regionKeys: Set<string>, skip: Set<string>, ownsRound: () => Promise<boolean>, max: number }} o
     */
    trashOrphans: async ({ regionKeys, skip, ownsRound, max }) => {
      if (!lines.settled() || !(await ownsRound())) return; // an unsettled index is no sighting either
      const keyOf = (/** @type {string} */ id) => id.slice(id.lastIndexOf("/") + 1);
      /** @param {string} key @param {Set<string>} [known] the index keys, read fresh unless the caller holds one for a synchronous pass */
      const named = (key, known = lines.namedKeys()) => known.has(key) || regionKeys.has(key) || skip.has(key);
      const knownKeys = lines.namedKeys(); // one read for the filter; the ripe loop below reads fresh (kvl7.9)
      const orphans = [...ids.keys()].filter((id) => !named(keyOf(id), knownKeys));
      const ripe = orphans.filter((id) => orphanSeen.has(id));
      orphanSeen = new Set(orphans); // the grace counts consecutive passes: a record that was no orphan this time starts again
      let tried = 0;
      for (const id of ripe) {
        if (tried >= max) break;
        const guid = ids.get(id);
        const rec = guid ? data.getRecord(guid) : null;
        if (!guid || !rec || named(keyOf(id))) continue;
        if (!lines.settled() || !(await ownsRound())) break;
        /** @type {any[]} */ let refs;
        try { refs = await rec.getBackReferences(); } catch { continue; } // an unreadable answer vetoes
        if (refs.some((r) => r.kind === "line")) continue;
        if (!lines.settled() || ids.get(id) !== guid || named(keyOf(id))) continue; // the last look and the trash share one synchronous step
        tried++;
        try { rec.trash(); } catch (e) { report(e); break; }
        for (let w = 0; w < 4 && ids.get(id) === guid; w++) await sleep(250); // the event may follow the call
      }
    },
  };

  // ------------------------------------------------------------- result notes

  /** The text of the marker line that opens a result note's plugin region. */
  const RESULT_MARKER_TEXT = "— Jira query results (updated by the plugin) —";

  /**
   * The result lines of one note read: the top-level lines after the region marker that carry
   * `jira.rkey`, display order. A line above the marker, a keyless line below it and a nested line
   * are never one, so the writer below cannot reach them (kvl7.7).
   * @param {ReturnType<typeof pluginRegion>} region
   * @returns {any[]}
   */
  const resultLines = (region) => (region.cut < 0 ? [] : region.topLevel.slice(region.cut + 1).filter((i) => i.props?.[RESULT_META] != null));

  /** The region's marker, then every later results marker: two devices that wrote before they saw each other made one each (nzes). @param {ReturnType<typeof pluginRegion>} region @returns {any[]} */
  const resultMarkers = (region) => (region.cut < 0 ? [] : region.topLevel.slice(region.cut).filter((i) => i === region.marker || i.props?.[MARKER_META] === "results"));

  /**
   * The plugin's tables of a note: the children of a results marker that carry the table meta themselves.
   * Any other table is the user's (data-loss guard, kvl7.25, nzes, igx3).
   * @param {ReturnType<typeof pluginRegion>} region @returns {any[]}
   */
  const resultTables = (region) => {
    const markers = new Set(resultMarkers(region).map((m) => m.guid));
    return region.own.filter((i) => i.type === "table" && markers.has(i.parent_guid) && i.props?.[TABLE_META] != null);
  };

  /** The signature of the one table of the plugin in a region, or "" when none or several stand there or a result line does. @param {ReturnType<typeof pluginRegion>} region @returns {string} */
  const shownSignature = (region) => {
    const tables = resultTables(region);
    return tables.length === 1 && !resultLines(region).length ? String(tables[0].props[TABLE_META]) : "";
  };

  /** Reads the note until `seen` accepts its region, at most `reads` times, and returns the last region: a fresh line is not in the list view right away (see writePart). @param {PluginRecord} rec @param {(region: ReturnType<typeof pluginRegion>) => boolean} seen @param {number} [reads] */
  const readUntil = async (rec, seen, reads = 12) => {
    let region = pluginRegion(await rec.getLineItems(false), rec.guid);
    for (let n = 1; n < reads && !seen(region); n++) {
      await sleep(750);
      region = pluginRegion(await rec.getLineItems(false), rec.guid);
    }
    return region;
  };

  /** The region with its marker: an absent one is appended after the last top-level line and waited for. @param {PluginRecord} rec @param {ReturnType<typeof pluginRegion>} region */
  const withMarker = async (rec, region) => {
    if (region.marker) return region;
    const after = region.topLevel.at(-1) ?? null;
    announce(rec, after);
    const made = await rec.createLineItem(null, after, "text", asSegs([{ type: "text", text: RESULT_MARKER_TEXT }]), { [MARKER_META]: "results" });
    if (!made) throw new Error("the results marker line was not created");
    region = await readUntil(rec, (r) => Boolean(r.marker));
    if (!region.marker) throw new Error("the results marker line never became visible within 9 s");
    return region;
  };

  /**
   * Deletes `doomed`, result lines and tables of the snapshot `region`, with the lines the snapshot held
   * below them. They are mapped to a fresh read: what left the region or its table meanwhile stays (by7.1).
   * @param {PluginRecord} rec @param {ReturnType<typeof pluginRegion>} region @param {any[]} doomed
   */
  const deleteDoomed = async (rec, region, doomed) => {
    if (!doomed.length) return;
    const ids = new Set(doomed.map((l) => l.guid));
    const held = [...region.byGuid.values()].filter((i) => ids.has(i.guid) || ancestorsOf(i, region.byGuid).some((a) => ids.has(a.guid)));
    const now = pluginRegion(await rec.getLineItems(false), rec.guid);
    /** A table counts only while it is still a child of the marker it had in the snapshot. */
    const moved = new Set(doomed.filter((l) => l.type === "table" && now.byGuid.get(l.guid)?.parent_guid !== region.parentOf.get(l.guid)).map((l) => l.guid));
    await deleteSubtrees(held.map((i) => now.byGuid.get(i.guid)).filter((i) => i && now.inRegion(i) && !moved.has(i.guid) && !ancestorsOf(i, now.byGuid).some((a) => moved.has(a.guid))), now.byGuid);
  };

  /** The last write of each result note. @type {Map<string, Promise<unknown>>} */ const noteWrites = new Map();
  /** Runs `write` after the last write of the note settled, so a clear never reads a region that a slower write still fills (4wvc). @template T @param {string} noteGuid @param {() => Promise<T>} write @returns {Promise<T>} */
  const inTurn = (noteGuid, write) => {
    const next = (noteWrites.get(noteGuid) ?? Promise.resolve()).then(write, write);
    noteWrites.set(noteGuid, next);
    const settled = () => { if (noteWrites.get(noteGuid) === next) noteWrites.delete(noteGuid); };
    next.then(settled, settled);
    return next;
  };

  /** @typedef {{ key: string, url: string, title?: string, recordGuid?: string | null }} ResultEntry */

  // ------------------------------------------------------------- embeds

  /** True once the startup self-check saw Thymer keep `props.itemref` on a transclusion line; every embed write waits for it. */
  let embedsOk = false;

  /**
   * The startup self-check: one transclusion line in the hidden state record that points at the state
   * line, read back fresh (a fresh line is not visible at once: one retry after 750 ms, as writePart
   * does), then deleted by its guid through a fresh handle, never another line. Any null, throw or
   * mismatch is a fail. shortcut: a crash between the create and the delete leaves one check line in
   * the hidden state record; upgrade when such leftovers show up in practice.
   * @returns {Promise<boolean>}
   */
  const embedSelfCheck = async () => {
    try {
      const rec = await getStateRec();
      const target = await stateLine();
      if (!rec || !target) return false;
      // The one transclusion write outside embeds.ensure: a probe line in the hidden state record, never in a note.
      const made = await rec.createLineItem(null, null, "transclusion", null, { itemref: target.guid });
      if (!made) return false;
      let back = await data.getLineItem(made.guid);
      if (!back) { await sleep(750); back = await data.getLineItem(made.guid); }
      const ok = back?.type === "transclusion" && back.props?.itemref === target.guid;
      await (await data.getLineItem(made.guid))?.delete();
      return ok;
    } catch {
      return false;
    }
  };

  const embeds = {
    /** Whether the startup self-check passed on this load. */
    ok: () => embedsOk,
    /**
     * The one owner of the embed child of a result line: among the line's direct transclusion children
     * exactly one has `props.itemref === recordGuid` (made as the first child when missing); a duplicate
     * and a child that embeds another ticket record go, through deleteSubtrees. Every other child stays,
     * a transclusion of a non-ticket record included. Only own lines are read (pluginRegion): the lines
     * of an embedded record that a note read lists are never candidates. A null `recordGuid` means the
     * line shows no card (level minimal): every ticket-card child goes and none is made. No-op returning
     * false with embeds off, or when the line is not visible yet (the next write finds it).
     * @param {string} lineGuid @param {string | null} recordGuid @param {string} [noteGuid] the note of the line; read from the line when absent
     * @param {any} [held] the handle of a line the caller just made or read: a fresh line is not readable by guid yet, and the child goes below this handle
     * @param {ReturnType<typeof pluginRegion>} [region] the caller's read of the note; read here when absent
     * @returns {Promise<boolean>} true when the line holds the embed
     */
    ensure: async (lineGuid, recordGuid, noteGuid, held, region) => {
      if (!embedsOk) return false;
      const line = held ?? (await data.getLineItem(lineGuid));
      const rec = data.getRecord(noteGuid ?? line?.record?.guid ?? "");
      if (!line || !rec) return false;
      region ??= pluginRegion(await rec.getLineItems(false), rec.guid);
      const children = region.embedsOf(lineGuid);
      const [keep, ...dupes] = children.filter((i) => i.props?.itemref === recordGuid);
      const stale = children.filter((i) => i.props?.itemref !== recordGuid && [...ids.values()].includes(i.props?.itemref));
      // Insert first, delete after: a failed create keeps the old embed.
      if (recordGuid && !keep && !(await rec.createLineItem(line, null, "transclusion", null, { itemref: recordGuid }))) throw new Error(`the embed line below ${lineGuid} was not created`);
      await deleteSubtrees([...dupes, ...stale], region.byGuid);
      return true;
    },
  };

  const results = {
    /** True when the note is missing or trashed; reads no line. @param {string} noteGuid */
    gone: (noteGuid) => !data.getRecord(noteGuid),
    /** The ticket keys the note's region holds, result lines in display order, then the keys of the tables; `lines` is the keys of the result lines alone; `signature` is the one of the shown table (shownSignature). { gone: true } when the note is missing or trashed. No write. @param {string} noteGuid */
    read: async (noteGuid) => {
      const rec = data.getRecord(noteGuid);
      if (!rec) return { gone: /** @type {const} */ (true) };
      const region = pluginRegion(await rec.getLineItems(false), noteGuid);
      const signature = shownSignature(region);
      const tableKeys = resultTables(region).flatMap((t) => String(t.props[TABLE_KEYS_META] ?? "").split(" ").filter(Boolean));
      const lines = resultLines(region).map((l) => String(l.props[RESULT_META]));
      return { keys: [...new Set([...lines, ...tableKeys])], lines, ...(signature ? { signature } : {}) };
    },
    /**
     * Makes the region hold exactly one link line per entry, in entry order, by diffing the region's
     * result lines against the entries: a missing key is created after its predecessor, a changed
     * line gets its segments through replaceSegments, a misplaced one is moved, and a line whose
     * key left (or a duplicate) is deleted with its children. Nothing above the marker and no
     * top-level line without `jira.rkey` is read or written; the marker is appended after the last
     * top-level line when absent. An entry without a title keeps the shown title (a new line shows
     * the key until a title source supplies one). Deletes act on a re-read, so a line the user moved
     * out of the region meanwhile stays (by7.1); a refused delete throws (by7.3). A table the
     * plugin wrote goes too, so a list note never owns a table (kvl7.25).
     * @param {string} noteGuid @param {ResultEntry[]} entries
     */
    write: (noteGuid, entries) => inTurn(noteGuid, async () => {
      const rec = data.getRecord(noteGuid);
      if (!rec) return { gone: /** @type {const} */ (true) };
      /** @type {Map<string, ResultEntry>} */ const want = new Map();
      for (const e of entries) if (!want.has(e.key)) want.set(e.key, e);
      const read = pluginRegion(await rec.getLineItems(false), noteGuid);
      if (!read.marker && !want.size) return { keys: [], changed: 0 }; // absent and nothing to show: no marker, nothing written
      const region = await withMarker(rec, read);
      /** The first line of a key stays; a later one and a key not wanted are doomed. @type {Map<string, any>} */ const keep = new Map();
      /** @type {any[]} */ const doomed = resultTables(region);
      for (const l of resultLines(region)) { const k = String(l.props[RESULT_META]); if (want.has(k) && !keep.has(k)) keep.set(k, l); else doomed.push(l); }
      const kept = resultLines(region).filter((l) => keep.get(String(l.props[RESULT_META])) === l);
      const order = [...want.keys()];
      const run = inPlace(kept.map((l) => order.indexOf(String(l.props[RESULT_META]))));
      /** The kept lines that stay: every other line is placed after its predecessor, around them. */
      const stays = new Set(kept.filter((_, i) => run.has(i)));
      let changed = 0; // result lines created, updated, moved or deleted; the marker is not one; embed writes are not result lines
      /** @type {string[]} */ const created = [];
      /** The line of each wanted key after the loop below. @type {Map<string, any>} */ const lineOf = new Map();
      /** The line the next one follows: the marker, then each entry's line. @type {any} */ let prev = region.marker;
      for (const [key, e] of want) {
        const line = keep.get(key);
        if (!line) {
          announce(rec, prev);
          const made = await rec.createLineItem(null, prev, "text", asSegs(resultSegments({ title: e.title ?? key, url: e.url })), { [RESULT_META]: key });
          if (!made) throw new Error(`the result line of ${key} was not created`);
          changed++;
          created.push(made.guid);
          prev = made;
          lineOf.set(key, made);
          continue;
        }
        const next = resultSegments({ title: e.title ?? line.segments?.[0]?.text?.title ?? key, url: e.url });
        if (JSON.stringify(next) !== JSON.stringify(line.segments) && (await replaceSegments(line.guid, next, line.segments))) changed++; // a concurrent edit makes it return false: the user's text stays
        if (!stays.has(line)) {
          const fresh = await data.getLineItem(line.guid); // a held handle may no-op (see deleteSubtrees)
          if (!fresh || !(await fresh.move(null, prev))) throw new Error(`the result line of ${key} could not be moved`);
          changed++;
        }
        prev = line;
        lineOf.set(key, line);
      }
      // undefined: no ticket record known, the line's children stay.
      for (const [key, e] of want) {
        if (e.recordGuid === undefined) continue;
        const line = lineOf.get(key);
        await embeds.ensure(line.guid, e.recordGuid, noteGuid, line, region);
      }
      await deleteDoomed(rec, region, doomed);
      changed += doomed.length; // shortcut: a doomed line the user moved out meanwhile still counts, a child does not
      if (created.length) await readUntil(rec, (r) => created.every((guid) => r.byGuid.has(guid))); // the next write of the note must see them
      return { keys: [...want.keys()], changed };
    }),
    /**
     * Makes the region hold one native table of the plugin, as a child of its first marker (kvl7.25). An equal
     * `signature` writes nothing. Otherwise the new table goes in and gets its signature and keys, then the
     * plugin's older tables and the lines of a list go. A failed insert or tag removes the new table and keeps
     * the old one, whose signature differs, so the next round writes again. Tables of the user stay (igx3).
     * shortcut: a stop of the app between the insert and the tag (4 to 133 ms) leaves one untagged table, which
     * counts as the user's, and a table the user makes or pastes under the marker in that window can be taken
     * for the new one; upgrade when the SDK returns the lines an insert made.
     * @param {string} noteGuid @param {string[]} keys the tickets of the rows @param {string} signature @param {string} md
     */
    writeTable: (noteGuid, keys, signature, md) => inTurn(noteGuid, async () => {
      const rec = data.getRecord(noteGuid);
      if (!rec) return { gone: /** @type {const} */ (true) };
      const region = await withMarker(rec, pluginRegion(await rec.getLineItems(false), noteGuid));
      if (shownSignature(region) === signature) return { keys, changed: 0 };
      const doomed = [...resultTables(region), ...resultLines(region)];
      /** The untagged tables under the marker that are new since `region`; a table the user moved there meanwhile is not. @param {ReturnType<typeof pluginRegion>} r */
      const added = (r) => r.own.filter((i) => i.type === "table" && i.parent_guid === region.marker.guid && i.props?.[TABLE_META] == null && !region.byGuid.has(i.guid));
      /** @type {ReturnType<typeof pluginRegion> | null} */ let now = null;
      tableWrites.set(noteGuid, true);
      try {
        if (!(await rec.insertFromMarkdown(md, region.marker, null))) throw new Error("the result table was not written");
        tableWrites.set(noteGuid, true); // again: a slow insert must not use up the window of its own events
        now = await readUntil(rec, (r) => added(r).length > 0);
        const tables = added(now);
        if (tables.length !== 1) throw new Error(tables.length ? "the new result table could not be told apart from another new table" : "the new result table never became visible within 9 s");
        if (!(await tables[0].setMetaProperties({ [TABLE_META]: signature, [TABLE_KEYS_META]: keys.join(" ") }))) throw new Error("the result table could not be marked");
      } catch (e) {
        try {
          now ??= await readUntil(rec, () => true, 1); // a failed insert can still have made its table
          const tables = added(now);
          if (tables.length === 1) await deleteDoomed(rec, now, tables); // else each round would add a table
        } catch { /* the first error names the cause */ }
        throw e;
      }
      await deleteDoomed(rec, region, doomed);
      return { keys, changed: 1 };
    }),
  };

  /** @type {Promise<PluginCollectionAPI[]> | null} */ let tickRead = null;
  /** One collection read for all record events of one tick; never an older one, so a property rename is seen (806b, 2pl). */
  const collectionsThisTick = () => {
    if (!tickRead) {
      tickRead = data.getAllCollections();
      queueMicrotask(() => { tickRead = null; });
    }
    return tickRead;
  };

  /**
   * Keeps the id map current with a record event. The record's id is dropped first — that
   * covers trashing, moving and a changed id — then re-added when the record is live in the
   * tickets collection, lowest guid winning.
   * @param {any} ev
   */
  async function syncRecordEvent(ev) {
    if (!ev.recordGuid) return;
    const n = ++eventSeq; // taken before any return or await: a newer event always outranks this one (bpy)
    lastEvent.set(ev.recordGuid, n);
    try {
      await applyRecordEvent(ev, n);
    } finally {
      if (lastEvent.get(ev.recordGuid) === n) lastEvent.delete(ev.recordGuid); // only events in flight stay
    }
  }

  /** The record events in flight: record guid to the number of its newest event (bpy). @type {Map<string, number>} */
  const lastEvent = new Map();
  let eventSeq = 0;

  /** syncRecordEvent's body; `n` is this event's number. @param {any} ev @param {number} n */
  async function applyRecordEvent(ev, n) {
    const trashed = ev.eventName === "record.updated" && ev.trashed === true; // trashed: it stays out
    const inTickets = !trashed && ticketsGuid !== "" && ev.collectionGuid === ticketsGuid;
    if (!inTickets && !ownRecords.has(ev.recordGuid)) return; // not a ticket record, now or before: no id to drop
    if (trashed) trashedGuids.add(ev.recordGuid); else trashedGuids.delete(ev.recordGuid); // before any await
    /** The record's id leaves the map before the await, so no reader sees a record that moved out or was trashed (by7.4). A dropped id is lost until some record is put back under it (l70f). */
    const drop = () => { for (const [id, g] of ids) if (g === ev.recordGuid) { ids.delete(id); lostIds.add(id); } };
    drop();
    if (!inTickets) return;
    // Read the configuration fresh, never cached — a rename between events must not strand the id
    // lookup (806b). The re-add waits for the await: its delete and set below stay one
    // synchronous step, so no reader of the map sees the id missing.
    const conf = (await collectionsThisTick()).find((c) => c.getGuid() === ev.collectionGuid)?.getConfiguration();
    if (lastEvent.get(ev.recordGuid) !== n) return; // a newer event for this record ran during the await and owns the outcome (bpy)
    drop();
    const id = data.getRecord(ev.recordGuid)?.prop(propName(conf, "jira_id", "Jira id"))?.text();
    if (!id) return;
    ownRecords.add(ev.recordGuid);
    const prev = ids.get(id);
    if (!prev || cmpStr(ev.recordGuid, prev) < 0) ids.set(id, ev.recordGuid); // lowest guid wins
    lostIds.delete(id); // a live record holds the id again: an ordinary update leaves nothing stale
  }

  /** Rebuilds the id map once when an event took an id and put none back: a surviving duplicate then wins by the lowest guid (l70f). Cost: one getAllRecords per such event, paid at the next use. */
  async function refreshIds() {
    if (!lostIds.size || !ticketsCol) return;
    const seen = [...lostIds];
    await scanTickets();
    for (const id of seen) lostIds.delete(id); // an event that lost an id during the read stays stale
  }

  // ------------------------------------------------------------- re-indexing

  /** Indexes every linkobj of one already-fetched line for the configured site; returns how many were new.
   * @param {any} line */
  async function indexLine(line) {
    const site = getSite();
    let added = 0;
    for (const s of line.segments ?? []) {
      if (s.type !== "linkobj") continue;
      const title = typeof /** @type {any} */ (s.text)?.title === "string" ? /** @type {any} */ (s.text).title : "";
      for (const k of keysOf(s, site)) {
        if (entries.has(ekey(line.guid, k.key))) continue; // an off entry stays detached — re-index never re-attaches it (mot)
        if (await add(line.guid, k.key, title)) added++;
      }
    }
    return added;
  }

  /** Indexes every linkobj of one line, eligibility checked afresh; returns how many were new.
   * @param {string} lineGuid */
  async function reIndexLine(lineGuid) {
    if (!(await eligibleForPaste(lineGuid))) return 0;
    const line = await data.getLineItem(lineGuid);
    if (!line || !Array.isArray(line.segments)) return 0;
    return indexLine(line);
  }

  /** @param {string} recordGuid */
  async function reIndexRecord(recordGuid) {
    const rec = data.getRecord(recordGuid);
    if (!rec || ownRecords.has(recordGuid)) return;
    const all = await rec.getLineItems(false); // one read for the whole record, not one per line (8fv)
    const region = pluginRegion(all, recordGuid);
    let added = 0;
    for (const item of region.own) {
      if (item.record?.guid !== recordGuid) continue;
      if (region.inRegion(item)) continue; // the plugin's own description region is never a user line (8fv)
      if (!Array.isArray(item.segments)) continue;
      added += await indexLine(item);
    }
    if (added) await state.setWatermark("links", null); // the batch age no longer describes what is on screen
  }

  // ------------------------------------------------------------- events

  /** @param {string | null} collectionGuid */
  const isHiddenEvent = (collectionGuid) => collectionGuid != null && hiddenGuids.has(collectionGuid);

  /** Reads one collection never seen and files its guid as plugin data or plain. A collection the read does not list yet is asked again by its next event. @param {string} guid */
  async function classify(guid) {
    const c = (await collectionsThisTick()).find((x) => x.getGuid() === guid);
    if (!c) return;
    if (isHiddenData(c.getConfiguration())) hiddenGuids.add(guid); else plainGuids.add(guid);
  }

  /**
   * Wraps a workspace-wide event handler. A collection read before runs it at once. An unknown one
   * (made after load, by any device) is classified first, once through collectionsThisTick, so the
   * handler never sees a marked collection as user data, whichever event comes first (kvl7.20).
   * A record of a hidden collection is plugin-owned from its first event on (8fv).
   * @param {(ev: any) => void} fn @returns {(ev: any) => void}
   */
  const gated = (fn) => (ev) => {
    const guid = ev.collectionGuid;
    const run = () => {
      if (ev.recordGuid && isHiddenEvent(ev.collectionGuid)) ownRecords.add(ev.recordGuid);
      fn(ev);
    };
    if (!guid || hiddenGuids.has(guid) || plainGuids.has(guid)) run();
    else guarded(classify(guid).then(run));
  };

  /** Every subscription openStore made, so off() can remove them all on unload (dcy/S16). @type {string[]} */
  const subIds = [];
  /** Registers one events.on subscription, on every collection unless told otherwise, and keeps its handler id for off(). The cast carries
   * the dynamic event name past the SDK's per-name overloads; every caller here is a literal.
   * @param {string} name @param {(ev: any) => void} fn @param {any} [options] */
  const listen = (name, fn, options = { collection: "*" }) => {
    const id = /** @type {any} */ (events).on(name, fn, options);
    if (id != null) subIds.push(id); // test stubs may return nothing from on() (dcy)
  };
  /** listen() for a workspace-wide handler that must never see a marked collection as user data. @param {string} name @param {(ev: any) => void} fn */
  const listenGated = (name, fn) => listen(name, gated(fn));
  /** The line events of the data collection. @param {string} name @param {(guid: string, ev: any) => void} fn */
  const listenData = (name, fn) => listen(name, (ev) => {
    if (ev.collectionGuid === dataCol?.getGuid() && ev.lineItemGuid) fn(ev.lineItemGuid, ev);
  });
  /** The local user's line events, never this plugin's own data. @param {string} name @param {(guid: string, ev: any) => void} fn */
  const listenUser = (name, fn) => listenGated(name, (ev) => {
    if (ev.source.isLocal && !isHiddenEvent(ev.collectionGuid) && ev.lineItemGuid) fn(ev.lineItemGuid, ev);
  });

  /** An undeleted line: null when its event fires, readable a moment later, and no second event follows (live probe, hq7r). Null when it stays gone for 3 s. @param {string} guid */
  const restored = async (guid) => {
    let line = await data.getLineItem(guid);
    for (let w = 0; w < 12 && !line; w++) {
      await sleep(250);
      line = await data.getLineItem(guid);
    }
    return line;
  };

  await resolveCollections();
  await rebuildIndex();

  // The data-collection scope keeps the in-memory index current with every device's writes.
  listenData("lineitem.created", (guid, ev) => {
    const e = entryFrom(guid, ev.metaProperties);
    if (e) putEntry(e);
  });
  listenData("lineitem.updated", (guid, ev) => {
    const changed = ev.metaProperties;
    if (!changed || !(LINK_META in changed)) return;
    const e = entryFrom(guid, changed);
    if (e) putEntry(e);
    else guarded(removeWhere((x) => x.guid === guid)); // the meta was cleared
  });
  listenData("lineitem.deleted", (guid) => guarded(removeWhere((x) => x.guid === guid)));
  listenData("lineitem.undeleted", (guid) => {
    guarded((async () => {
      const l = await restored(guid); // the event carries no meta, so re-read the restored line
      const e = l ? entryFrom(l.guid, l.props) : null;
      if (e) putEntry(e);
    })());
  });

  // The workspace-wide listeners serve the local user's actions and ignore this plugin's own data.
  listenUser("lineitem.deleted", (guid) => {
    guarded(removeWhere((e) => !e.off && e.line === guid)); // an off entry outlives the line's delete, so undelete never re-attaches it (mot)…
    for (const e of entries.values()) if (e.off && e.line === guid && e.level) guarded(patchEntry(e, { level: undefined })); // …but its pin ends with the line (kvl7.21)
  });
  listenUser("lineitem.updated", (guid, ev) => {
    const edited = ev.getSegments();
    if (edited && lines.isSelfWrite(guid, edited)) return; // our own write echoing back — the one owner of that comparison (90c)
    selfWrites.delete(guid); // a real edit ends the signature: a later edit back to the written segments is the user's (0ya8)
    recentEdits.set(guid, true);
    if (!ev.hasSegments() || !edited) return;
    /** @type {Set<string>} */ const present = new Set();
    const here = normalizeSite(getSite());
    /** @type {Map<string, string>} the host each key's link points at: the configured site wins, else the first */ const hostOf = new Map();
    for (const s of edited) for (const k of linkedKeys(s)) { present.add(k.key); if (!hostOf.has(k.key) || k.host === here) hostOf.set(k.key, k.host); } // a link of any site stays, as in rewrite (22s.8)
    const linked = edited.flatMap((/** @type {any} */ s) => (s.type === "linkobj" ? keysOf(s, here).map((k) => ({ key: k.key, title: typeof s.text?.title === "string" ? s.text.title : "" })) : []));
    guarded((async () => {
      await removeWhere((e) => e.line === guid && !present.has(e.key)); // a tracked link left the line — off entries go with it (mot)
      for (const e of [...entries.values()]) { // an entry follows the site its link points at: a round asks and pins only the configured one (kvl7.29, gy9t)
        const host = e.line === guid ? hostOf.get(e.key) : undefined;
        if (host && host !== (e.site ?? here)) await patchEntry(e, { site: host });
      }
      for (const { key, title } of linked) { // a link split or joined onto this line keeps updating (0ya8)
        const at = ekey(guid, key);
        if (entries.has(at) || !sourceOf(key, title)) continue;
        if (!(await eligibleForPaste(guid))) break;
        const source = sourceOf(key, title); // both again: another event may have run during the await
        if (!source || entries.has(at) || attaching.has(at)) continue;
        attaching.add(at);
        dropped.delete(key);
        try { await add(guid, key, title, source.level); } finally { attaching.delete(at); }
      }
    })());
  });
  listenUser("lineitem.undeleted", (guid) => {
    guarded(restored(guid).then(() => reIndexLine(guid)).then((added) => (added ? state.setWatermark("links", null) : undefined)));
  });
  listenUser("lineitem.moved", (guid) => {
    guarded((async () => {
      const line = await data.getLineItem(guid); // a move carries no meta, so re-read the line and its subtree (d548)
      if (!line) return;
      const page = line.record?.guid ?? "";
      /** @type {Set<string>} */ const moved = new Set([guid, ...(await line.getTreeContext()).descendants.map((/** @type {any} */ d) => d.guid)]);
      for (const e of lines.index()) if (moved.has(e.line) && e.page !== page) await add(e.line, e.key, e.title); // off entries stay untouched (mot)
    })());
  });
  listenGated("record.updated", (ev) => {
    guarded(syncRecordEvent(ev)); // the id map stays current on every device
    if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
    if (ev.trashed === true && ev.recordGuid) guarded(dropTrashedPage(ev.recordGuid)); // an off entry survives the trash too (mot)
    else if (ev.trashed === false && ev.recordGuid) guarded(reIndexRecord(ev.recordGuid));
  });
  listenGated("record.created", (ev) => guarded(syncRecordEvent(ev))); // a ticket record is plugin-owned the moment any device makes it: gated() owns it (8fv)
  listen("record.moved", (ev) => guarded(syncRecordEvent(ev)));
  let resolving = false;
  let resolveAgain = false;
  /** Re-reads the hidden collections and the link index from scratch; a call during a running one makes it run once more (klh). */
  const reresolve = () => {
    if (resolving) { resolveAgain = true; return; }
    resolving = true;
    guarded((async () => {
      try {
        do {
          resolveAgain = false;
          await resolveCollections(); // the id map too
          await rebuildIndex();
        } while (resolveAgain);
      } finally {
        resolving = false;
      }
    })());
  };
  listen("reload", reresolve);
  // Another device's marked collection is plugin data at once, and a lower guid wins (k43): adopt it now, not at the next reload (29g).
  /** @param {any} ev a collection.created or collection.updated event */
  const adoptLower = (ev) => {
    const guid = ev.collectionGuid;
    if (!guid) return;
    /** A new guid or a lower winner re-resolves; a save of the current winner never does, for it would drop the record caches mid-round (kvl7.20). @param {any} custom */
    const adopt = (custom) => {
      if (!isHiddenData({ custom })) { plainGuids.add(guid); return; }
      const known = hiddenGuids.has(guid);
      hiddenGuids.add(guid);
      /** @param {string} marker @param {string} winner */
      const lower = (marker, winner) => custom[marker] === true && winner !== "" && cmpStr(guid, winner) < 0;
      if (!known || lower(DATA_MARKER, dataCol?.getGuid() ?? "") || lower(TICKETS_MARKER, ticketsGuid)) reresolve();
    };
    if (ev.json) adopt(ev.json.custom); // synchronous: its events are hidden from this tick on
    else guarded((async () => {
      const c = (await data.getAllCollections()).find((x) => x.getGuid() === guid);
      if (c) adopt(c.getConfiguration()?.custom);
    })());
  };
  listen("collection.created", adoptLower); // a late sync may deliver the marked collection only as created
  listen("collection.updated", adoptLower);

  /** Removes every listener openStore registered — no handler may survive a plugin unload (dcy/S16). */
  const off = () => { for (const id of subIds) /** @type {any} */ (events).off?.(id); }; // stubs may have no off()

  embedsOk = await embedSelfCheck(); // before any embed write, once per load
  if (!embedsOk) report(new Error("embeds are off on this device (Thymer changed the embed format); notes show links only."));

  return { state, tickets, lines, results, embeds, off };
}
