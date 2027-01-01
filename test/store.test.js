// @ts-check
// Unit tests at the data seam of src/store.js tickets.rows()/upsert (thymer-jira-s8p): identity must be
// the Jira id property — never the record name or Key — and upsert must write both Jira id and Key. The fake models no line API,
// so these stay off the live-only semantics covered by thymer-jira-pgq/ard and the CUJ suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { expiring, isHiddenData, openStore, recordName, rewriteAction } from "../src/store.js";

/** openStore with no real waits: a save the fakes make is visible at once (ked). @type {typeof openStore} */
const openNow = (data, events, deps) => openStore(data, events, { sleep: async () => {}, ...deps });
import { refresh, upsertNow } from "../src/refresh.js";
import { DEFAULT_FIELDS } from "../src/issue.js";
import { fakeData, fakeJira, importTable, mkIssue } from "./fakes.js";

/** The minimal-level field set provision() expects to find already present. */
const MINIMAL_FIELDS = (/** @type {Record<string, boolean>} */ custom) => ({
  fields: [
    { id: "key", label: "Key", type: "text" },
    { id: "status", label: "Status", type: "choice", choices: [] },
    { id: "jira_hash", label: "Jira hash", type: "text" },
    { id: "jira_state", label: "Jira state", type: "choice", choices: [{ id: "no-longer-in-query", label: "no longer in query" }] },
  ],
  custom,
});


// ---------------------------------------------------------------------------------------------
// The hidden tickets collection (thymer-jira-kvl7.5): one record per site plus key, per-part stamp.
// ---------------------------------------------------------------------------------------------

/** The field set provision() leaves on the tickets collection: ids are stable, labels may be renamed (806b). */
const TICKET_FIELDS = [
  { id: "jira_id", label: "Jira id", type: "text" },
  { id: "key", label: "Key", type: "text" },
  { id: "status", label: "Status", type: "text" },
  { id: "priority", label: "Priority", type: "text" },
  { id: "assignee", label: "Assignee", type: "text" },
  { id: "jira_url", label: "Jira URL", type: "url" },
  { id: "jira_hash", label: "Jira hash", type: "text" },
];
const SITE = "x.test";
/** A tickets collection seed. @param {any[]} [records] @returns {any} */
const ticketsColSeed = (records = []) => ({ guid: "tickets-col", name: "Jira tickets", config: { fields: TICKET_FIELDS.map((f) => ({ ...f })), custom: { jira_tickets: true } }, records });
/** A seeded ticket record of SITE. @param {string} guid @param {string} key @param {Record<string, any>} [props] @returns {any} */
const ticketRec = (guid, key, props = {}) => ({ guid, name: key, props: { "Jira id": `${SITE}/${key}`, Key: key, ...props } });
/** @param {string} key */
const jiraIssue = (key) => ({ key, fields: {} });
/** The shape owned() hands upsert: full hash, part hashes, stamp and title, plus any extra `values`. @param {string} hash @param {{ description?: string, comments?: string }} [parts] @param {{ summary: string } & Record<string, any>} [values] */
const own = (hash, parts = {}, values = { summary: "Sum", status: "To Do" }) => ({ hash, parts, stamp: [hash, parts.description ?? "", parts.comments ?? ""].join(" ").trim(), ...values });

/**
 * A store over a tickets collection holding `o.records`, plus `o.extra` collections, all wired with lines.
 * @param {{ records?: any[], tickets?: any, extra?: any[], site?: string, links?: Array<{ line: string, page: string, key: string, title: string, off?: boolean }>, onError?: (e: unknown) => void }} [o] `tickets` replaces the default tickets collection seed; `links` are index entries the store loads at open
 */
async function ticketStore(o = {}) {
  const dataCol = dataColSeed();
  const tcol = o.tickets ?? ticketsColSeed(o.records ?? []);
  const extra = o.extra ?? [];
  const data = /** @type {any} */ (fakeData([dataCol, tcol, ...extra]));
  const seam = withLines(data);
  for (const c of [dataCol, tcol, ...extra]) seam.wireCol(c);
  for (const l of o.links ?? []) seam.mkLine(dataCol.records[1], { guid: `idx-${l.line}-${l.key}`, props: { "jira.link": JSON.stringify(l) } }); // the "links" record
  const cap = captureEvents();
  let site = o.site ?? SITE;
  const store = await openNow(data, /** @type {any} */ (cap.events), { getSite: () => site, onError: o.onError });
  return { store, data, seam, tcol, dataCol, fire: cap.fire, setSite: (/** @type {string} */ s) => { site = s; } };
}

test("upsert writes the id, Key, title and stamp of one ticket record, and no Status, Priority, Assignee or Jira URL property (kvl7.22)", async () => {
  const { store, tcol } = await ticketStore();
  assert.deepEqual(await store.tickets.rows(), []);
  const o = own("h1", {}, { summary: "Sum A", status: "To Do", priority: "High", assignee: "Ada", jiraUrl: "https://x.test/browse/AB-1" });
  await store.tickets.upsert(jiraIssue("AB-1"), o, {});
  const made = tcol.records.find((/** @type {any} */ r) => r.props["Jira id"] === "x.test/AB-1");
  assert.ok(made, "a record carrying the id exists");
  assert.deepEqual(made.props, { "Jira id": "x.test/AB-1", Key: "AB-1", title: "Sum A", "Jira hash": "h1" });
  assert.deepEqual(await store.tickets.rows(), [{ key: "AB-1", hash: "h1", parts: {}, level: undefined, setId: "" }]);
  assert.equal(store.tickets.guidOf("AB-1"), made.guid);
  assert.equal(store.tickets.guidOf("B-2"), null);
});

test("upsert writes the owned title and leaves old Status, Priority, Assignee and Jira URL properties alone", async () => {
  const { store, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { title: "Old", Status: "Old", Priority: "Old", Assignee: "Ada", "Jira URL": "u" })] });
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", {}, { summary: "New", status: "Done" }), {});
  assert.deepEqual(tcol.records[0].props, { "Jira id": "x.test/A-1", Key: "A-1", title: "New", Status: "Old", Priority: "Old", Assignee: "Ada", "Jira URL": "u", "Jira hash": "h2" });
});

test("the id map adopts records by the Jira id property only — a name is never identity (0mf regression)", async () => {
  const seeds = [
    { guid: "g-seed-1", name: "BB-2", props: { "Jira id": "x.test/AB-9", "Jira hash": "h9 d9" } }, // identity lives in the prop…
    { guid: "g-seed-2", name: "x.test/AB-1", props: {} },                                          // …not here: named like an id, no prop
  ];
  const { store, tcol } = await ticketStore({ records: seeds });
  assert.deepEqual(await store.tickets.rows(), [{ key: "AB-9", hash: "h9", parts: { description: "d9" }, level: undefined, setId: "" }]);
  await store.tickets.upsert(jiraIssue("AB-1"), own("h1"), {});
  assert.equal(tcol.records.length, 3, "no id match means a NEW record — the named one stays untouched");
  await store.tickets.upsert(jiraIssue("AB-9"), own("h10"), {});
  assert.equal(tcol.records.length, 3, "the mapped record updates in place");
  assert.equal(tcol.records[0].props["Jira hash"], "h10");
});

test("the lowest guid wins a duplicated id", async () => {
  const { store } = await ticketStore({ records: [ticketRec("g-b", "A-1"), ticketRec("g-a", "A-1"), ticketRec("g-c", "B-2")] });
  assert.equal(store.tickets.guidOf("A-1"), "g-a");
  assert.equal(store.tickets.guidOf("B-2"), "g-c");
});

test("rows() reads the Jira hash label once for any number of records", async () => {
  const { store, tcol } = await ticketStore({ records: [ticketRec("g-1", "AB-1"), ticketRec("g-2", "BC-2"), ticketRec("g-3", "CD-3")] });
  let reads = 0;
  const getConf = tcol.getConfiguration;
  tcol.getConfiguration = () => (reads++, getConf());
  assert.equal((await store.tickets.rows()).length, 3);
  assert.equal(reads, 1, "the label is read before the loop, not once per record");
});

// The creation path keeps the production 1.5 s duplicate-dedup wait, so it outlives the 500 ms default.
test("the tickets collection is found-only at load and made, hidden and provisioned, by the first upsert (1xb)", { timeout: 4_000 }, async () => {
  const data = /** @type {any} */ (fakeData([dataColSeed()]));
  /** @type {any[]} */ const made = [];
  const all = data.getAllCollections;
  data.getAllCollections = async () => [...(await all()), ...made];
  const getRecord = data.getRecord;
  data.getRecord = (/** @type {string} */ g) => getRecord(g) ?? made.flatMap((c) => c.records).find((/** @type {any} */ r) => r.guid === g) ?? null;
  // fakeData's createCollection throws as a tripwire; this test owns a counting one instead.
  data.createCollection = async () => {
    /** @type {any} */ const c = { guid: `made-${made.length}`, name: "", config: { fields: [], custom: {} }, records: [] };
    c.getGuid = () => c.guid;
    c.getName = () => c.name;
    c.getConfiguration = () => c.config;
    c.saveConfiguration = async (/** @type {any} */ conf) => ((c.config = conf), true);
    c.getAllRecords = async () => c.records;
    c.createRecord = (/** @type {string} */ name) => {
      /** @type {any} */ const r = { guid: `made-rec-${c.records.length}`, name, props: {}, getLineItems: async () => [] };
      r.getName = () => r.name;
      r.prop = (/** @type {string} */ label) => ({ set: (/** @type {any} */ v) => { r.props[label] = v; }, text: () => (typeof r.props[label] === "string" ? r.props[label] : null) });
      c.records.push(r);
      return r.guid;
    };
    made.push(c);
    return c;
  };
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), { getSite: () => SITE });
  assert.equal(made.length, 0, "plugin load must not mint a tickets collection");
  assert.deepEqual(await store.tickets.rows(), []);
  await store.tickets.upsert(jiraIssue("A-1"), own("h1"), {});
  await store.tickets.upsert(jiraIssue("A-1"), own("h2"), {});
  assert.equal(made.length, 1, "the first upsert makes exactly one tickets collection");
  assert.equal(made[0].config.name, "Jira tickets");
  assert.equal(made[0].config.custom.jira_tickets, true);
  assert.deepEqual(made[0].config.sidebar_display_mode, { mode: "hidden_completely" });
  assert.deepEqual(made[0].config.fields.map((/** @type {any} */ f) => f.id), ["jira_id", "key", "jira_hash"], "only the properties that stay: every other value is a body line (kvl7.22)");
  assert.equal(made[0].records.length, 1, "and the second upsert updates its record");
});

test("one key upserted for two notes in two collections gives one record: one id, one createRecord call", async () => {
  const colA = /** @type {any} */ ({ ...targetColSeed([]), guid: "col-a" });
  const colB = /** @type {any} */ ({ ...targetColSeed([]), guid: "col-b" });
  const { store, tcol } = await ticketStore({ extra: [colA, colB] });
  let creates = 0;
  const create = tcol.createRecord;
  tcol.createRecord = (/** @type {string} */ name) => (creates++, create(name));
  let userCreates = 0;
  for (const c of [colA, colB]) { const make = c.createRecord; c.createRecord = (/** @type {string} */ name) => (userCreates++, make(name)); }
  for (const hash of ["h1", "h2"]) await store.tickets.upsert(jiraIssue("A-1"), own(hash), {}); // the same ticket reached from a note in each collection
  assert.equal(creates, 1);
  assert.equal(userCreates, 0, "nothing is written into a user collection");
  assert.equal(tcol.records.length, 1);
  assert.equal(store.tickets.guidOf("A-1"), tcol.records[0].guid, "the one record holds the id");
});

test("a site switch gives a new record for the same key and leaves the old one untouched (6bm4)", async () => {
  const { store, tcol, setSite } = await ticketStore({ site: "x.test" });
  await store.tickets.upsert(jiraIssue("AB-1"), own("hx"), {});
  const first = tcol.records[0];
  const before = JSON.stringify(first.props);
  setSite("y.test");
  assert.equal(store.tickets.guidOf("AB-1"), null, "the key is unknown on the new site");
  await store.tickets.upsert(jiraIssue("AB-1"), own("hy"), {});
  assert.equal(tcol.records.length, 2);
  assert.equal(JSON.stringify(first.props), before, "the old site's record is untouched");
  assert.deepEqual(await store.tickets.rows(), [{ key: "AB-1", hash: "hy", parts: {}, level: undefined, setId: "" }], "rows are the current site's");
  assert.notEqual(store.tickets.guidOf("AB-1"), first.guid);
  setSite("x.test");
  assert.equal(store.tickets.guidOf("AB-1"), first.guid);
  assert.deepEqual(await store.tickets.rows(), [{ key: "AB-1", hash: "hx", parts: {}, level: undefined, setId: "" }]);
  assert.deepEqual(tcol.records.map((/** @type {any} */ r) => r.props["Jira id"]).sort(), ["x.test/AB-1", "y.test/AB-1"], "each site keeps its own record");
});

test("a renamed Jira id and Jira hash property keep identity and writes working across a reload (806b)", async () => {
  const col = ticketsColSeed();
  for (const f of col.config.fields) { if (f.id === "jira_id") f.label = "Ticket id"; if (f.id === "jira_hash") f.label = "Ticket hash"; }
  const t = await ticketStore({ tickets: col });
  await t.store.tickets.upsert(jiraIssue("AB-1"), own("h1"), {});
  t.fire("reload", {});
  await tick();
  await t.store.tickets.upsert(jiraIssue("AB-1"), own("h2"), {});
  assert.equal(col.records.length, 1, "the second upsert updates the record instead of duplicating it");
  assert.equal(col.records[0].props["Ticket id"], "x.test/AB-1", "the id write follows the renamed property");
  assert.equal(col.records[0].props["Ticket hash"], "h2", "the hash write follows the renamed property");
  assert.deepEqual(await t.store.tickets.rows(), [{ key: "AB-1", hash: "h2", parts: {}, level: undefined, setId: "" }], "rows() reads under the current labels");
});

test("an upsert without a tickets collection rejects and writes nothing (by7.17)", { timeout: 4_000 }, async () => {
  const dataCol = dataColSeed();
  const data = /** @type {any} */ (fakeData([dataCol]));
  data.createCollection = async () => null; // the new tickets collection is not visible
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), { getSite: () => SITE });
  await assert.rejects(() => store.tickets.upsert(jiraIssue("A-1"), own("h1"), {}), /tickets collection is not available/);
  assert.deepEqual(await store.tickets.rows(), []);
});

test("rewriteAction owns all five refresh-write outcomes", () => {
  const base = { recentlyEdited: false, present: true, shownTitle: "Old T", oldTitle: "Old T", newTitle: "New T" };
  assert.equal(rewriteAction({ ...base, recentlyEdited: true }), "deferred"); // a fresh local edit wins over everything and confirms nothing (8nb)
  assert.equal(rewriteAction({ ...base, present: false }), "detached"); // the line is gone or the linkobj left it
  assert.equal(rewriteAction({ ...base, shownTitle: "User T" }), "detached"); // a rewritten title detaches for good
  assert.equal(rewriteAction({ ...base, newTitle: "Old T" }), "skipped"); // nothing changed
  assert.equal(rewriteAction(base), "written");
  assert.equal(rewriteAction({ ...base, shownTitle: "New T" }), "indexed"); // the line shows Jira's title already, only the index lags (zwfn)
  assert.equal(rewriteAction({ ...base, shownTitle: "New T", otherSite: true }), "indexed"); // present wins: otherSite only applies to an absent key
  assert.equal(rewriteAction({ ...base, shownTitle: "New T", recentlyEdited: true }), "deferred"); // a fresh edit still wins
  assert.equal(rewriteAction({ ...base, shownTitle: "New T", present: false }), "detached");
});

test("a rejecting SDK call inside an event handler reaches onError, never an unhandled promise (nai)", async () => {
  const col = /** @type {any} */ ({ guid: "data-col", name: "Jira data", config: MINIMAL_FIELDS({ jira_data: true }), records: [] });
  const ticketsCol = /** @type {any} */ ({ guid: "tickets-col", name: "Jira tickets", config: MINIMAL_FIELDS({ jira_tickets: true }), records: [] });
  /** @type {unknown[]} */ const seen = [];
  /** @type {Record<string, Array<(ev: any) => void>>} */ const handlers = {};
  const events = { on: (/** @type {string} */ name, /** @type {any} */ fn) => { (handlers[name] ??= []).push(fn); return name; }, off: () => {} };
  const data = /** @type {any} */ (fakeData([col, ticketsCol]));
  // fakeData models no line API (the s8p boundary), so this test owns the one method it needs.
  let boom = false;
  data.getLineItem = async () => { if (boom) throw new Error("sdk boom"); return null; };
  await openNow(/** @type {any} */ (data), /** @type {any} */ (events), { onError: (/** @type {unknown} */ e) => seen.push(e) });
  seen.length = 0; // fakeData models no line API, so the open-time embed self-check failed and reported once (kvl7.10)

  const fire = (/** @type {string} */ name, /** @type {any} */ ev) => { for (const fn of handlers[name] ?? []) fn(ev); };
  // Seed one index entry through the data-collection created event — no line modeling needed.
  fire("lineitem.created", { collectionGuid: "data-col", lineItemGuid: "idx-1", source: { isLocal: false }, metaProperties: { "jira.link": JSON.stringify({ line: "user-line", page: "pg-1", key: "AB-1", title: "T" }) } });
  boom = true; // the index line's delete now fails at the SDK boundary
  /** @type {unknown} */ let unhandled = null;
  const onUnhandled = (/** @type {any} */ e) => { unhandled = e; };
  process.on("unhandledRejection", onUnhandled);
  fire("lineitem.deleted", { collectionGuid: "data-col", lineItemGuid: "idx-1", source: { isLocal: false } });
  await new Promise((r) => setTimeout(r, 60)); // let the rejection settle
  process.off("unhandledRejection", onUnhandled);
  assert.equal(seen.length, 1, "the handler rejection must reach onError");
  assert.match(String(/** @type {any} */ (seen[0])?.message ?? seen[0]), /sdk boom/);
  assert.equal(unhandled, null, "no unhandled promise may escape the dispatch");
});

test("isHiddenData identifies the plugin's own collections by marker, never by name (lip)", () => {
  assert.equal(isHiddenData({ custom: { jira_data: true } }), true);
  assert.equal(isHiddenData({ custom: { jira_tickets: true } }), true);
  assert.equal(isHiddenData({ custom: {}, name: "Jira data" }), false, "a renamed collection is targetable again");
  assert.equal(isHiddenData(null), false);
});

// ---------------------------------------------------------------------------------------------
// The line-API seam for the tests below (8fv and friends): fakeData models no line API, so these
// attach one AFTER it ran — fakeData overwrites seeded methods during augmentation.
// ---------------------------------------------------------------------------------------------

/** One fake line's seed. `after` sets the placement like the SDK: undefined appends, null inserts first, a guid inserts right after that line (8b1a). @typedef {{ guid?: string, parentGuid?: string, type?: string, segments?: any[], props?: Record<string, any>, after?: string | null }} LineSeed */
/** The withLines() result: a line API over one fakeData() seam. @typedef {object} LineSeam @property {Map<string, any>} byGuid @property {boolean} failInserts @property {((ev: any) => void) | null} created gets one local lineitem.created event per imported line that is no cell, after the insert promise resolved @property {string[]} writes every line write in order, "kind guid" (create, segments, move, delete, markdown) @property {(rec: any, o: LineSeed) => any} mkLine @property {(rec: any) => void} wireRec @property {(col: any) => void} wireCol */

/**
 * Adds a line API over a fakeData() result: every record wired through wireCol() gets
 * getLineItems/createLineItem/insertFromMarkdown, and every line resolves through data.getLineItem
 * with a parent chain behind getTreeContext (ancestors[0] is the immediate parent). Seed lines in
 * display order — the store reads them positionally. `failInserts` scripts a failed markdown write
 * for every record at once (53o).
 * @param {any} data a fakeData() result
 * @returns {LineSeam}
 */
function withLines(data) {
  /** @type {Map<string, any>} */ const byGuid = new Map();
  /** @type {string[]} */ const writes = [];
  data.getLineItem = async (/** @type {string} */ g) => byGuid.get(g) ?? null;
  /** One fake line of `rec`; parent_guid "" makes it top-level. @param {any} rec @param {LineSeed} o */
  function mkLine(rec, o) {
    /** @type {any} */ const line = {
      guid: o.guid ?? `l-${Math.random().toString(36).slice(2, 10)}`,
      record: rec,
      parent_guid: o.parentGuid ?? "",
      type: o.type ?? "text",
      segments: o.segments ?? [],
      props: { ...(o.props ?? {}) },
    };
    line.setMetaProperty = async (/** @type {string} */ k, /** @type {any} */ v) => ((line.props[k] = v), true);
    line.setMetaProperties = async (/** @type {Record<string, any>} */ p) => (writes.push(`meta ${line.guid}`), Object.assign(line.props, p), true);
    line.setSegments = async (/** @type {any[]} */ s) => (writes.push(`segments ${line.guid}`), (line.segments = [...s]), true);
    /** The SDK's move: the line and its descendants leave and re-enter right after `afterItem` (null: first); a new parent of null makes it top level. */
    line.move = async (/** @type {any} */ newParent, /** @type {any} */ afterItem) => {
      writes.push(`move ${line.guid}`);
      const under = (/** @type {any} */ l) => { let p = l.parent_guid; while (p) { if (p === line.guid) return true; p = byGuid.get(p)?.parent_guid ?? ""; } return false; };
      const block = rec.__lines.filter((/** @type {any} */ l) => l === line || under(l));
      rec.__lines = rec.__lines.filter((/** @type {any} */ l) => !block.includes(l));
      line.parent_guid = newParent?.guid ?? "";
      const at = afterItem ? rec.__lines.findIndex((/** @type {any} */ l) => l.guid === afterItem.guid) : -1;
      let end = at + 1;
      while (at >= 0 && end < rec.__lines.length && (() => { let p = rec.__lines[end].parent_guid; while (p) { if (p === afterItem.guid) return true; p = byGuid.get(p)?.parent_guid ?? ""; } return false; })()) end++;
      rec.__lines.splice(end, 0, ...block);
      return line;
    };
    line.delete = async () => {
      // A table, a row or a column refuses while one of its cells holds a line, and an empty one takes its cells along (probe row pzyi).
      const kids = (/** @type {string} */ g) => rec.__lines.filter((/** @type {any} */ l) => l.parent_guid === g);
      const along = line.type === "table" ? kids(line.guid) : /^table-(row|column)$/.test(line.type) ? kids(line.parent_guid).filter((/** @type {any} */ l) => l.type === "table-cell" && l.guid.includes(line.guid.slice(1))) : [];
      if ([...along, ...(line.type === "table-cell" ? [line] : [])].some((l) => kids(l.guid).length)) return false;
      writes.push(`delete ${line.guid}`);
      for (const l of [line, ...along]) { byGuid.delete(l.guid); const i = rec.__lines.indexOf(l); if (i >= 0) rec.__lines.splice(i, 1); }
      return true;
    };
    line.getTreeContext = async () => {
      /** @type {any[]} */ const chain = [];
      let cur = byGuid.get(line.parent_guid);
      while (cur) { chain.push(cur); cur = byGuid.get(cur.parent_guid); }
      /** @type {any[]} */ const desc = []; // any order — the store only reads guids (d548)
      for (const l of byGuid.values()) {
        let p = l.parent_guid;
        while (p) { if (p === line.guid) { desc.push(l); break; } p = byGuid.get(p)?.parent_guid ?? ""; }
      }
      return { ancestors: chain, descendants: desc }; // immediate parent first, rootmost last
    };
    if (o.after === undefined) rec.__lines.push(line); // seeded lines append, like the display order they stand for
    else if (o.after === null) { const p = o.parentGuid ? rec.__lines.findIndex((/** @type {any} */ l) => l.guid === o.parentGuid) : -1; rec.__lines.splice(p + 1, 0, line); } // the SDK inserts a null afterItem as first child: first line of the record, or right below its parent
    else { const i = rec.__lines.findIndex((/** @type {any} */ l) => l.guid === o.after); rec.__lines.splice(i < 0 ? rec.__lines.length : i + 1, 0, line); }
    byGuid.set(line.guid, line);
    return line;
  }
  /** Wires one record with the line APIs. @param {any} rec */
  function wireRec(rec) {
    rec.__lines = [];
    rec.getLineItems = async () => rec.__lines.slice();
    // The fake honours the SDK's afterItem rule (null: insert as first child), so a test can catch a marker that lands above user notes (8b1a).
    rec.createLineItem = async (/** @type {any} */ parent, /** @type {any} */ afterItem, /** @type {any} */ type, /** @type {any[]} */ segments, /** @type {any} */ props) => { const l = mkLine(rec, { parentGuid: parent?.guid ?? "", type, segments: segments ?? [], props, after: afterItem ? afterItem.guid : null }); writes.push(`create ${l.guid}`); return l; };
    rec.__inserts = []; // every markdown written, in order
    // The SDK's boolean result is what 53o checks; a written markdown becomes one line right after `afterItem`, so part rewrites can be told apart. A table becomes the lines of importTable, under `parent` and before its earlier children when there is one.
    rec.insertFromMarkdown = async (/** @type {string} */ md, /** @type {any} */ parent, /** @type {any} */ afterItem) => {
      if (seam.failInserts) return false;
      rec.__inserts.push(md);
      writes.push("markdown");
      if (md.startsWith("| ")) {
        /** @type {any[]} */ const made = [];
        importTable(md, (o) => { made.push(mkLine(rec, { ...o, parentGuid: o.parentGuid ?? parent?.guid ?? "", after: made.at(-1)?.guid ?? afterItem?.guid ?? null })); return made.at(-1); });
        setTimeout(() => { for (const l of made) if (l.type !== "table-cell") seam.created?.({ lineItemGuid: l.guid, recordGuid: rec.guid, collectionGuid: "target-col", parentGuid: l.parent_guid, type: l.type, source: { isLocal: true } }); });
        return true;
      }
      mkLine(rec, { segments: [{ type: "text", text: md }], after: afterItem ? afterItem.guid : null });
      return true;
    };
  }
  /** Wires one collection and every record it creates later. @param {any} col */
  function wireCol(col) {
    const origCreate = col.createRecord;
    col.createRecord = (/** @type {string} */ name) => { const g = origCreate(name); wireRec(col.records.find((/** @type {any} */ r) => r.guid === g)); return g; };
    for (const r of col.records) wireRec(/** @type {any} */ (r));
  }
  /** @type {LineSeam} */ const seam = { byGuid, failInserts: false, created: null, writes, mkLine, wireRec, wireCol };
  return seam;
}

/** An events fake that records every subscription id and lets a test fire an event by name. */
function captureEvents() {
  /** @type {Record<string, Array<(ev: any) => void>>} */ const handlers = {};
  /** @type {string[]} */ const ons = [];
  /** @type {string[]} */ const offed = [];
  const events = {
    on: (/** @type {string} */ name, /** @type {any} */ fn) => { (handlers[name] ??= []).push(fn); const id = `h-${ons.length}`; ons.push(id); return id; },
    off: (/** @type {string} */ id) => { offed.push(id); },
  };
  /** @param {string} name @param {any} ev */
  const fire = (name, ev) => { for (const fn of handlers[name] ?? []) fn(ev); };
  return { events, fire, ons, offed };
}

/** A hidden-data collection seed whose "state" and "links" records already exist. @returns {any} */
const dataColSeed = () => ({ guid: "data-col", name: "Jira data", config: MINIMAL_FIELDS({ jira_data: true }), records: [
  { guid: "state-rec", name: "state", props: {} },
  { guid: "links-rec", name: "links", props: {} },
] });

/** A target collection seed holding one note record. @param {Array<any>} [records] @returns {any} */
const targetColSeed = (records) => ({ guid: "target-col", name: "Team board", config: MINIMAL_FIELDS({}), records: records ?? [{ guid: "note-rec", name: "Note", props: {} }] });

/** Lets guarded() promise chains settle. */
const tick = () => new Promise((r) => setTimeout(r, 60));

test("eligibleForPaste excludes the plugin's own description region (8fv)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const noteRec = targetCol.records[0];
  seam.mkLine(noteRec, { guid: "user-top", segments: [] });                       // above the marker: a user line
  seam.mkLine(noteRec, { guid: "marker-1", props: { "jira.marker": "1" } });      // the description marker
  seam.mkLine(noteRec, { guid: "plugin-body", segments: [] });                    // top-level AFTER it: plugin-written (the S1 bug)
  seam.mkLine(noteRec, { guid: "body-child", parentGuid: "plugin-body" });        // a descendant of the region
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), {});
  assert.equal(await store.lines.eligibleForPaste("user-top"), true);
  assert.equal(await store.lines.eligibleForPaste("plugin-body"), false, "a top-level line after the marker is the plugin's own");
  assert.equal(await store.lines.eligibleForPaste("body-child"), false, "its descendants too");
});

// ---------------------------------------------------------------------------------------------
// The body of a ticket record: a description part and a comments part, each rewritten on its own part hash (c3u, 53o, by7.3).
// ---------------------------------------------------------------------------------------------

/** The visible shape of a ticket body: a marker line as [name], any other line as its first text. @param {any} rec */
const body = (rec) => rec.__lines.map((/** @type {any} */ l) => (l.props?.["jira.marker"] != null ? `[${l.props["jira.marker"]}]` : l.segments?.[0]?.text ?? ""));

/** A store whose first upsert of A-1 wrote both parts; the insert log is cleared after. */
async function writtenBoth() {
  const t = await ticketStore();
  await t.store.tickets.upsert(jiraIssue("A-1"), own("h1", { description: "d1", comments: "c1" }), { descriptionMd: "# D", commentsMd: "# C" });
  const rec = t.tcol.records[0];
  assert.deepEqual(body(rec), ["[description]", "# D", "[comments]", "# C"]);
  const guids = rec.__lines.map((/** @type {any} */ l) => l.guid);
  rec.__inserts.length = 0;
  return { ...t, rec, guids };
}

test("upsert at extended writes the fields part above the description, and an upsert with nothing rendered writes no line (kvl7.22)", async () => {
  const t = await ticketStore();
  const rec = () => t.tcol.records[0];
  await t.store.tickets.upsert(jiraIssue("A-1"), own("h1", { description: "d1" }), { fieldsMd: "Status: To Do\n\nPriority: High", descriptionMd: "# D" });
  assert.deepEqual(body(rec()), ["[fields]", "Status: To Do\n\nPriority: High", "[description]", "# D"], "the fields part sits first");
  assert.equal(rec().props.Status, undefined, "no Status property");
  rec().__inserts.length = 0;
  const guids = rec().__lines.map((/** @type {any} */ l) => l.guid);
  await t.store.tickets.upsert(jiraIssue("A-1"), own("h1", { description: "d1" }), {});
  assert.deepEqual(rec().__inserts, [], "a second upsert with nothing rendered writes no markdown");
  assert.deepEqual(rec().__lines.map((/** @type {any} */ l) => l.guid), guids, "and touches no line");
});

test("a fields part that arrives late is made above the existing description and comments, and a description goes between the two (kvl7.22)", async () => {
  const { store, rec } = await writtenBoth();
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d1", comments: "c1" }), { fieldsMd: "Status: To Do" });
  assert.deepEqual(body(rec), ["[fields]", "Status: To Do", "[description]", "# D", "[comments]", "# C"]);
  const t = await ticketStore();
  await t.store.tickets.upsert(jiraIssue("A-1"), own("h1", { comments: "c1" }), { fieldsMd: "Status: To Do", commentsMd: "# C" });
  await t.store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d1", comments: "c1" }), { descriptionMd: "# D" });
  assert.deepEqual(body(t.tcol.records[0]), ["[fields]", "Status: To Do", "[description]", "# D", "[comments]", "# C"], "the new description marker follows the fields part, not the comments");
});

test("a status-only change writes no body part and stores the new stamp (c3u)", async () => {
  const { store, rec, guids } = await writtenBoth();
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d1", comments: "c1" }, { summary: "Sum", status: "Done" }), {});
  assert.deepEqual(rec.__inserts, [], "no insertFromMarkdown call");
  assert.deepEqual(rec.__lines.map((/** @type {any} */ l) => l.guid), guids, "no line was added or deleted");
  assert.equal(rec.props["Jira hash"], "h2 d1 c1");
  assert.equal(rec.props.Status, undefined, "Status is a body line now, never a property (kvl7.22)");
});

test("a description-only change rewrites only the description part (c3u)", async () => {
  const { store, rec, guids } = await writtenBoth();
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d2", comments: "c1" }), { descriptionMd: "# D2" });
  assert.deepEqual(rec.__inserts, ["# D2"]);
  assert.deepEqual(body(rec), ["[description]", "# D2", "[comments]", "# C"]);
  const kept = rec.__lines.map((/** @type {any} */ l) => l.guid);
  for (const g of [guids[0], guids[2], guids[3]]) assert.ok(kept.includes(g), `${g} is untouched`);
  assert.ok(!kept.includes(guids[1]), "the old description line is gone");
  assert.equal(rec.props["Jira hash"], "h2 d2 c1");
});

test("a comments-only change rewrites only the comments part (c3u)", async () => {
  const { store, rec, guids } = await writtenBoth();
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d1", comments: "c2" }), { commentsMd: "# C2" });
  assert.deepEqual(rec.__inserts, ["# C2"]);
  assert.deepEqual(body(rec), ["[description]", "# D", "[comments]", "# C2"]);
  const kept = rec.__lines.map((/** @type {any} */ l) => l.guid);
  for (const g of [guids[0], guids[1], guids[2]]) assert.ok(kept.includes(g), `${g} is untouched`);
  assert.ok(!kept.includes(guids[3]), "the old comments line is gone");
  assert.equal(rec.props["Jira hash"], "h2 d1 c2");
});

test("the description part sits above the comments part whichever is written first (8b1a)", async () => {
  const a = await ticketStore();
  await a.store.tickets.upsert(jiraIssue("A-1"), own("h1"), { commentsMd: "# C" });
  await a.store.tickets.upsert(jiraIssue("A-1"), own("h2"), { descriptionMd: "# D" });
  assert.deepEqual(body(a.tcol.records[0]), ["[description]", "# D", "[comments]", "# C"]);
  const b = await ticketStore();
  await b.store.tickets.upsert(jiraIssue("A-1"), own("h1"), { descriptionMd: "# D" });
  await b.store.tickets.upsert(jiraIssue("A-1"), own("h2"), { commentsMd: "# C" });
  assert.deepEqual(body(b.tcol.records[0]), ["[description]", "# D", "[comments]", "# C"]);
});

test("an empty part with no marker writes no marker", async () => {
  const { store, tcol } = await ticketStore();
  await store.tickets.upsert(jiraIssue("A-1"), own("h1"), { descriptionMd: "", commentsMd: "" });
  assert.deepEqual(body(tcol.records[0]), []);
});

test("the part writer deletes only the lines of its own part (data-loss guard)", async () => {
  const { store, seam, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1")] });
  const rec = tcol.records[0];
  seam.mkLine(rec, { guid: "stray", segments: [{ type: "text", text: "stray" }] }); // above every marker: no part's line
  seam.mkLine(rec, { guid: "stray-child", parentGuid: "stray" });
  seam.mkLine(rec, { guid: "d-mark", props: { "jira.marker": "description" } });
  seam.mkLine(rec, { guid: "d-body" });
  seam.mkLine(rec, { guid: "d-child", parentGuid: "d-body" });
  seam.mkLine(rec, { guid: "c-mark", props: { "jira.marker": "comments" } });
  seam.mkLine(rec, { guid: "c-body" });
  await store.tickets.upsert(jiraIssue("A-1"), own("h1", { description: "d", comments: "c" }), { descriptionMd: "# D2" });
  for (const g of ["stray", "stray-child", "d-mark", "c-mark", "c-body"]) assert.ok(seam.byGuid.has(g), `${g} survived the description rewrite`);
  for (const g of ["d-body", "d-child"]) assert.ok(!seam.byGuid.has(g), `${g} was the description's own`);
  await store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d", comments: "c2" }), { commentsMd: "# C2" });
  for (const g of ["stray", "stray-child", "d-mark", "c-mark"]) assert.ok(seam.byGuid.has(g), `${g} survived the comments rewrite`);
  assert.ok(!seam.byGuid.has("c-body"), "c-body was the comments' own");
  assert.deepEqual(body(rec).filter((/** @type {string} */ t) => t !== ""), ["stray", "[description]", "# D2", "[comments]", "# C2"]);
});

test("a failed part write rejects upsert and keeps the old stamp (53o)", async () => {
  for (const [part, rendered] of /** @type {Array<[string, Record<string, string>]>} */ ([["description", { descriptionMd: "# D" }], ["comments", { commentsMd: "# C" }]])) {
    const { store, seam, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "old-hash" })] });
    seam.failInserts = true; // the markdown never lands
    await assert.rejects(() => store.tickets.upsert(jiraIssue("A-1"), own("new-hash", { description: "d", comments: "c" }), rendered), /not written/, part);
    assert.equal(tcol.records.length, 1, "the upsert updated the seeded record");
    assert.equal(tcol.records[0].props["Jira hash"], "old-hash", `a failed ${part} write must leave the old stamp`);
  }
});

test("a failure in the second part leaves the old stamp, so the next round redoes both (53o)", async () => {
  const { store, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "old-hash" })] });
  const rec = tcol.records[0];
  const real = rec.insertFromMarkdown;
  let calls = 0;
  rec.insertFromMarkdown = async (/** @type {any[]} */ ...a) => (++calls === 2 ? false : real(...a));
  await assert.rejects(() => store.tickets.upsert(jiraIssue("A-1"), own("new-hash", { description: "d", comments: "c" }), { descriptionMd: "# D", commentsMd: "# C" }), /comments markdown was not written/);
  assert.equal(rec.props["Jira hash"], "old-hash");
});

test("a failed insert keeps the old lines of that part (by7.3)", async () => {
  for (const rendered of /** @type {Array<Record<string, string>>} */ ([{ descriptionMd: "# D" }, { commentsMd: "# C" }])) {
    const { store, seam, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1")] });
    const rec = tcol.records[0];
    seam.mkLine(rec, { guid: "d-mark", props: { "jira.marker": "description" } });
    seam.mkLine(rec, { guid: "d-body" });
    seam.mkLine(rec, { guid: "c-mark", props: { "jira.marker": "comments" } });
    seam.mkLine(rec, { guid: "c-body" });
    seam.failInserts = true;
    await assert.rejects(() => store.tickets.upsert(jiraIssue("A-1"), own("h2", { description: "d", comments: "c" }), rendered), /not written/);
    for (const g of ["d-body", "c-body"]) assert.ok(seam.byGuid.has(g), `${g} survives a failed insert`);
  }
});

test("a delete that resolves false rejects upsert and keeps the old stamp (by7.3)", async () => {
  const { store, seam, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "old-hash" })] });
  const rec = tcol.records[0];
  seam.mkLine(rec, { guid: "d-mark", props: { "jira.marker": "description" } });
  seam.mkLine(rec, { guid: "d-body" }).delete = async () => false; // the SDK resolved without removing it
  await assert.rejects(() => store.tickets.upsert(jiraIssue("A-1"), own("new-hash", { description: "d" }), { descriptionMd: "# D" }), /could not be deleted/);
  assert.equal(rec.props["Jira hash"], "old-hash", "a failed delete leaves the old stamp");
});

test("a ticket record's lines are plugin-owned from load, and from its creation event on (8fv)", async () => {
  const { tcol, seam, store, fire } = await ticketStore({ records: [ticketRec("rec-1", "A-1")] });
  const seeded = seam.mkLine(tcol.records[0], { guid: "seeded-line", segments: [{ type: "text", text: "A-2 says hi" }] });
  assert.equal(await store.lines.eligibleForPaste(seeded.guid), false, "a ticket record found at load is plugin-owned");
  const guid = tcol.createRecord("A-3"); // the SDK would announce this on every device
  fire("record.created", { collectionGuid: "tickets-col", recordGuid: guid, source: { isLocal: false } });
  await tick();
  const made = seam.mkLine(tcol.records.find((/** @type {any} */ r) => r.guid === guid), { guid: "made-line", segments: [{ type: "text", text: "A-2 says hi" }] });
  assert.equal(await store.lines.eligibleForPaste(made.guid), false, "a ticket record is plugin-owned from its creation event on");
});

test("rewrite defers when the line changed between its read and its write (by7.2)", async () => {
  const { data, line, store } = await linkedLine("x.test");
  const get = data.getLineItem;
  let n = 0;
  data.getLineItem = async (/** @type {string} */ g) => {
    if (g === "user-line" && ++n === 2) line.segments = [...line.segments, { type: "text", text: " typed" }]; // the user types while the write awaits its handle
    return get(g);
  };
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  assert.equal(n, 2, "rewrite read the line, then refetched it for the write");
  assert.deepEqual(line.segments.map((/** @type {any} */ x) => x.type), ["linkobj", "text"], "the typed text survives");
  assert.equal(line.segments[0].text.title, "Old T", "nothing was written over the edit");
});

test("write compares against the caller's expected segments, and without them reads at write time", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const line = seam.mkLine(targetCol.records[0], { guid: "user-line", segments: [{ type: "text", text: "!" }] });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });
  const seen = [{ type: "text", text: "!" }]; // what the caller read when it opened its list
  line.segments = [{ type: "text", text: "!x" }]; // the user typed while the list was open
  assert.equal(await store.lines.write("user-line", "!jira", seen), false, "a line changed since the caller's read is refused");
  assert.deepEqual(line.segments, [{ type: "text", text: "!x" }], "the typed text survives");
  assert.equal(await store.lines.write("user-line", "!jira", [{ type: "text", text: "!x" }]), true, "positive control: an unchanged line is written");
  assert.deepEqual(line.segments.map((/** @type {any} */ s) => s.text), ["!jira"]);
  assert.equal(await store.lines.write("user-line", "!jira-jql"), true, "no expected: the write-time read stands");
  assert.deepEqual(line.segments.map((/** @type {any} */ s) => s.text), ["!jira-jql"]);
});

test("a link index line whose delete fails stays indexed and the detached rewrite defers (1mf7)", async () => {
  const { data, seam, idx: [idx] } = linkSeed({ segments: [{ type: "text", text: "the link left this line" }] });
  idx.delete = async () => false; // the SDK resolved without removing the index line
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "the entry stays in memory, so the next round retries the delete");
  assert.ok(seam.byGuid.get("idx-1"), "and the index line is still on disk");
});

test("a link index line that deletes cleanly leaves the index on a detached rewrite (1mf7)", async () => {
  const { seam, store } = await linkedLine("x.test", { segments: [{ type: "text", text: "the link left this line" }] });
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "detached");
  assert.deepEqual(store.lines.index(), [], "the entry is gone once its index line is deleted");
  assert.equal(seam.byGuid.get("idx-1"), undefined, "and so is the index line");
});

test("a line delete that fails on one index entry still removes its siblings (1mf7)", async () => {
  const { data, seam, idx: [first] } = linkSeed({ segments: [], keys: ["AB-1", "AB-2"] });
  first.delete = async () => false;
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), { getSite: () => "x.test" });
  fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "the failed delete stays; the sibling is dropped, no early stop");
  assert.equal(seam.byGuid.get("idx-2"), undefined, "AB-2's index line was deleted");
});

test("a site change keeps old-site links indexed and unchanged; switching back refreshes them (by7.30)", async () => {
  let site = "y.test";
  const { seam, line, store } = await linkedLine(() => site);
  // The new site's unfiltered round does not know AB-1, so refresh marks it missing.
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "Old T (not found)"), "skipped");
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "the old-site entry stays in the index");
  assert.ok(seam.byGuid.get("idx-1"), "and so does its index line");
  assert.equal(line.segments[0].text.title, "Old T", "the line is unchanged");
  site = "x.test";
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "written");
  assert.equal(line.segments[0].text.title, "New T", "switching back refreshes the link");
});

test("a user-edited title detaches as off and survives undelete, pruning and reload (mot)", async () => {
  // The user renamed the link's shown title; the index still remembers "Old T".
  const { data, seam, line: userLine } = linkSeed({ segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "User T" } }] });
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), { getSite: () => "x.test" });
  assert.deepEqual((await store.lines.index()).map((e) => e.key), ["AB-1"], "the seeded entry loaded");

  const r = await store.lines.rewrite("user-line", "AB-1", "Old T", "New T");
  assert.equal(r, "detached");
  assert.equal(userLine.segments[0].text.title, "User T", "the user's title is never rewritten");
  const idx = seam.byGuid.get("idx-1");
  assert.ok(idx, "the index line survives as off instead of being deleted");
  assert.equal(JSON.parse(idx.props["jira.link"]).off, true, "off rides in the jira.link meta");
  assert.deepEqual(await store.lines.index(), [], "an off entry never surfaces");

  // Undelete re-index must not re-attach the link under the user's title.
  fire("lineitem.undeleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual(await store.lines.index(), [], "re-index keeps the off entry detached");

  // Line-delete and record-trash pruning keep off entries.
  fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  fire("record.updated", { collectionGuid: "target-col", recordGuid: "note-rec", trashed: true, source: { isLocal: true } });
  await tick();
  assert.ok(seam.byGuid.get("idx-1"), "the off entry survives both prunings");

  // A reload rebuilds the index from the persisted meta and keeps off.
  fire("reload", {});
  await tick();
  assert.equal(JSON.parse(seam.byGuid.get("idx-1").props["jira.link"]).off, true, "the persisted off survives the reload");
  assert.deepEqual(await store.lines.index(), [], "and so does its exclusion");
});

test("rewrite marks its write as a self write and changed segments are not one (28f/90c)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const noteRec = targetCol.records[0];
  const userLine = seam.mkLine(noteRec, { guid: "user-line", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "Old T" } }] });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  seam.mkLine(linksRec, { guid: "idx-1", segments: [], props: { "jira.link": JSON.stringify({ line: "user-line", page: "note-rec", key: "AB-1", title: "Old T" }) } });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });

  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "written");
  assert.equal(userLine.segments[0].text.title, "New T");
  assert.equal(store.lines.isSelfWrite("user-line", userLine.segments), true, "the rewrite's own echo is a self write (28f)");
  assert.equal(store.lines.isSelfWrite("user-line", [{ type: "text", text: "A-2" }]), false, "a second key typed within the TTL changed the line — not a self write (90c)");
});

test("insertAfter makes a sibling right after the line, marks it a self write and refuses a gone line (kvl7.14)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const noteRec = targetCol.records[0];
  seam.mkLine(noteRec, { guid: "a" });
  seam.mkLine(noteRec, { guid: "b-parent" });
  seam.mkLine(noteRec, { guid: "b-child", parentGuid: "b-parent" });
  seam.mkLine(noteRec, { guid: "c" });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), {});
  const segs = [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "T" } }];

  const top = await store.lines.insertAfter("a", segs);
  assert.deepEqual(noteRec.__lines.map((/** @type {any} */ l) => l.guid).slice(0, 3), ["a", top?.guid, "b-parent"], "right after the line");
  assert.equal(top?.parent_guid, "");
  assert.equal(top?.type, "text");
  assert.equal(store.lines.isSelfWrite(/** @type {string} */ (top?.guid), segs), true, "its echo is a self write");

  const nested = await store.lines.insertAfter("b-child", segs);
  assert.equal(nested?.parent_guid, "b-parent", "a sibling of a nested line stays under its parent");

  assert.equal(await store.lines.insertAfter("gone", segs), null);
});

// ---------------------------------------------------------------------------------------------
// The 2026-12-16 review findings one ticket each: a35f/a169, 806b, 6954/926a, d548, ea5f, 8b1a.
// ---------------------------------------------------------------------------------------------

test("rewrite updates every same-key link on a line and keeps user-renamed ones (a35f/a169)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const noteRec = targetCol.records[0];
  // Both links show the tracked title: refresh writes both.
  const both = seam.mkLine(noteRec, { guid: "line-both", segments: [
    { type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "Old T" } },
    { type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "Old T" } },
  ] });
  // The first link carries a user-renamed title, the second the tracked one: only the second moves.
  const mixed = seam.mkLine(noteRec, { guid: "line-mixed", segments: [
    { type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "User T" } },
    { type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "Old T" } },
  ] });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  seam.mkLine(linksRec, { segments: [], props: { "jira.link": JSON.stringify({ line: "line-both", page: noteRec.guid, key: "AB-1", title: "Old T" }) } });
  seam.mkLine(linksRec, { segments: [], props: { "jira.link": JSON.stringify({ line: "line-mixed", page: noteRec.guid, key: "AB-1", title: "Old T" }) } });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });

  assert.equal(await store.lines.rewrite("line-both", "AB-1", "Old T", "New T"), "written");
  assert.deepEqual(both.segments.map((/** @type {any} */ s) => s.text.title), ["New T", "New T"], "both links of the key are refreshed");
  assert.equal(await store.lines.rewrite("line-mixed", "AB-1", "Old T", "New T"), "written");
  assert.deepEqual(mixed.segments.map((/** @type {any} */ s) => s.text.title), ["User T", "New T"], "the user-renamed link stays untouched");
});

// ---------------------------------------------------------------------------------------------
// The id map follows the record events of the tickets collection (by7.4, bpy, 2pl); the hidden collection is never indexed (F5).
// ---------------------------------------------------------------------------------------------

test("a record moved out of the tickets collection leaves the id map at once (by7.4)", async () => {
  const colB = /** @type {any} */ ({ ...targetColSeed([]), guid: "col-b" });
  const { store, tcol, fire } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "h1" })], extra: [colB] });
  assert.equal(store.tickets.guidOf("A-1"), "rec-1");
  colB.records.push(...tcol.records.splice(0, 1)); // the user drags the record into another collection
  fire("record.moved", { collectionGuid: "col-b", recordGuid: "rec-1", source: { isLocal: true } });
  assert.equal(store.tickets.guidOf("A-1"), null, "no tick: the id is already gone");
  assert.deepEqual(await store.tickets.rows(), []);
});

test("a record trashed while an earlier update awaits stays out of the id map, and its untrash puts it back (bpy)", async () => {
  const { store, fire } = await ticketStore({ records: [ticketRec("r1", "A-1")] });
  fire("record.updated", { eventName: "record.updated", collectionGuid: "tickets-col", recordGuid: "r1", source: { isLocal: false } });
  fire("record.updated", { eventName: "record.updated", collectionGuid: "tickets-col", recordGuid: "r1", trashed: true, source: { isLocal: false } });
  await tick();
  assert.equal(store.tickets.guidOf("A-1"), null);
  fire("record.updated", { eventName: "record.updated", collectionGuid: "tickets-col", recordGuid: "r1", trashed: false, source: { isLocal: false } });
  await tick();
  assert.equal(store.tickets.guidOf("A-1"), "r1");
});

// A trash, move-out or id change that empties an id leaves the map stale; the next lookup rebuilds it, so a surviving duplicate takes over (l70f).
const trashEvent = (/** @type {string} */ recordGuid) => ({ eventName: "record.updated", collectionGuid: "tickets-col", recordGuid, trashed: true, source: { isLocal: false } });
/** A store whose first upsert already ran, so the lookup-time scan of ensureTickets is spent and only the event path can fix the map. @param {any[]} records */
async function armedTicketStore(records) {
  const t = await ticketStore({ records });
  await t.store.tickets.upsert(jiraIssue("ZZ-9"), own("hz"), {});
  return { ...t, rec: (/** @type {string} */ g) => t.tcol.records.find((/** @type {any} */ r) => r.guid === g) };
}

test("trashing the lower-guid duplicate promotes the survivor: the next upsert writes it, no third record (l70f)", async () => {
  const { store, tcol, fire, rec } = await armedTicketStore([ticketRec("g-a", "A-1"), ticketRec("g-b", "A-1", { "Jira hash": "old" })]);
  assert.equal(store.tickets.guidOf("A-1"), "g-a");
  tcol.records.splice(tcol.records.indexOf(rec("g-a")), 1); // getAllRecords no longer lists the trashed record
  fire("record.updated", trashEvent("g-a"));
  await tick();
  await store.tickets.upsert(jiraIssue("A-1"), own("h2"), {});
  assert.equal(tcol.records.length, 2, "createRecord is not called: g-b and ZZ-9");
  assert.equal(rec("g-b").props["Jira hash"], "h2");
  assert.equal(store.tickets.guidOf("A-1"), "g-b");
});

test("a trashed record that getAllRecords still lists never wins the rebuild (l70f)", async () => {
  const { store, tcol, fire, rec } = await armedTicketStore([ticketRec("g-a", "AB-1"), ticketRec("g-b", "AB-1", { "Jira hash": "old" })]);
  fire("record.updated", trashEvent("g-a"));
  await tick();
  assert.deepEqual((await store.tickets.rows()).filter((r) => r.key === "AB-1"), [{ key: "AB-1", hash: "old", parts: {}, level: undefined, setId: "" }]);
  await store.tickets.upsert(jiraIssue("AB-1"), own("h2"), {});
  assert.equal(tcol.records.length, 3, "no new record");
  assert.equal(rec("g-b").props["Jira hash"], "h2");
  assert.equal(rec("g-a").props["Jira hash"], undefined, "the trashed record is not written");
  fire("record.updated", { ...trashEvent("g-a"), trashed: false });
  await tick();
  assert.equal(store.tickets.guidOf("AB-1"), "g-a", "its untrash puts it back as the lowest guid");
});

test("trashing the only record of an id removes the id: the next upsert creates a record (l70f)", async () => {
  const { store, tcol, fire, rec } = await armedTicketStore([ticketRec("g-a", "AB-1")]);
  tcol.records.splice(tcol.records.indexOf(rec("g-a")), 1);
  fire("record.updated", trashEvent("g-a"));
  await tick();
  assert.deepEqual((await store.tickets.rows()).map((r) => r.key), ["ZZ-9"]);
  await store.tickets.upsert(jiraIssue("AB-1"), own("h1"), {});
  assert.equal(tcol.records.length, 2, "ZZ-9 and a new AB-1 record");
  assert.notEqual(store.tickets.guidOf("AB-1"), "g-a");
  assert.ok(store.tickets.guidOf("AB-1"));
});

test("a survivor with another Jira id is never promoted to the trashed record's id (l70f)", async () => {
  const { store, tcol, fire, rec } = await armedTicketStore([ticketRec("g-a", "A-1"), ticketRec("g-b", "B-2")]);
  tcol.records.splice(tcol.records.indexOf(rec("g-a")), 1);
  fire("record.updated", trashEvent("g-a"));
  await tick();
  await store.tickets.upsert(jiraIssue("A-1"), own("h1"), {});
  assert.equal(tcol.records.length, 3, "A-1 got a new record: g-b, ZZ-9 and it");
  assert.equal(rec("g-b").props["Jira hash"], undefined, "B-2's record is untouched");
  assert.equal(store.tickets.guidOf("B-2"), "g-b");
  assert.notEqual(store.tickets.guidOf("A-1"), "g-b");
});

test("ordinary updates of a synced record never rebuild the id map (l70f)", async () => {
  const { store, tcol, fire } = await armedTicketStore([ticketRec("g-a", "A-1")]);
  let reads = 0;
  const read = tcol.getAllRecords;
  tcol.getAllRecords = async () => { reads++; return read(); };
  for (let i = 0; i < 3; i++) { fire("record.updated", { collectionGuid: "tickets-col", recordGuid: "g-a", source: { isLocal: false } }); await tick(); }
  await store.tickets.rows();
  await store.tickets.upsert(jiraIssue("A-1"), own("h1"), {});
  assert.equal(reads, 0, "the id was re-set by each event: nothing is stale");
});

test("another device's new record and a changed id reach the id map (created, updated)", async () => {
  const { store, tcol, fire } = await ticketStore({ records: [ticketRec("r1", "A-1")] });
  const guid = tcol.createRecord("B-2");
  tcol.records.find((/** @type {any} */ r) => r.guid === guid).props["Jira id"] = "x.test/B-2";
  fire("record.created", { collectionGuid: "tickets-col", recordGuid: guid, source: { isLocal: false } });
  await tick();
  assert.equal(store.tickets.guidOf("B-2"), guid);
  tcol.records[0].props["Jira id"] = "x.test/A-7"; // the id of r1 changed on another device
  fire("record.updated", { collectionGuid: "tickets-col", recordGuid: "r1", source: { isLocal: false } });
  await tick();
  assert.equal(store.tickets.guidOf("A-1"), null);
  assert.equal(store.tickets.guidOf("A-7"), "r1");
});

test("record events of one tick share one collection read, later ones read again (2pl)", async () => {
  const { data, fire } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "h1" })] });
  let reads = 0;
  const read = data.getAllCollections;
  data.getAllCollections = async () => { reads++; return read(); };
  const event = { collectionGuid: "tickets-col", recordGuid: "rec-1", source: { isLocal: false } };
  for (let i = 0; i < 5; i++) fire("record.updated", event);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(reads, 1);
  fire("record.updated", event);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(reads, 2, "no read is reused across ticks: a property rename is seen");
});

test("trashing or restoring a tickets record triggers no index work (F5)", async () => {
  const { store, seam, dataCol, tcol, fire } = await ticketStore({ records: [ticketRec("tk-1", "A-1")] });
  // An index entry whose page is the ticket record: the trash handler would delete it if it saw the event.
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  const meta = { "jira.link": JSON.stringify({ line: "l-1", page: "tk-1", key: "AB-1", title: "T" }) };
  seam.mkLine(linksRec, { guid: "idx-1", segments: [], props: meta });
  fire("lineitem.created", { collectionGuid: "data-col", lineItemGuid: "idx-1", source: { isLocal: false }, metaProperties: meta });
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"]);
  let reads = 0;
  const read = tcol.records[0].getLineItems;
  tcol.records[0].getLineItems = async () => { reads++; return read(); };
  fire("record.updated", { collectionGuid: "tickets-col", recordGuid: "tk-1", trashed: true, source: { isLocal: true } });
  await tick();
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "no dropTrashedPage: the entry stays");
  assert.ok(seam.byGuid.get("idx-1"), "and so does its index line");
  fire("record.updated", { collectionGuid: "tickets-col", recordGuid: "tk-1", trashed: false, source: { isLocal: true } });
  await tick();
  assert.equal(reads, 0, "no re-index read of the restored record");
});

test("an index line whose meta key is not an issue key stays out of the index (by7.9)", async () => {
  const dataCol = dataColSeed();
  const data = fakeData([dataCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  seam.mkLine(linksRec, { guid: "idx-bad", segments: [], props: { "jira.link": JSON.stringify({ line: "l-1", page: "p", key: "A-1) OR project = X", title: "T" }) } });
  seam.mkLine(linksRec, { guid: "idx-good", segments: [], props: { "jira.link": JSON.stringify({ line: "l-2", page: "p", key: "AB-1", title: "T" }) } });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), {});
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "a key that could rewrite the JQL never enters the index");
});

test("moving a linked line re-pages the entries of the line and its children (d548)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  /** @type {any} */ const otherCol = { guid: "other-col", name: "Board B", config: MINIMAL_FIELDS({}), records: [{ guid: "note-rec-2", name: "N2", props: {} }] };
  const data = fakeData([dataCol, targetCol, otherCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.wireCol(otherCol);
  const noteRec = targetCol.records[0];
  const destRec = otherCol.records[0];
  const moved = seam.mkLine(noteRec, { guid: "moved-line", segments: [] });
  const child = seam.mkLine(noteRec, { guid: "child-line", parentGuid: "moved-line" });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  for (const [line, key] of [["moved-line", "AB-1"], ["child-line", "AB-2"]]) {
    seam.mkLine(linksRec, { segments: [], props: { "jira.link": JSON.stringify({ line, page: noteRec.guid, key, title: `T-${key}` }) } });
  }
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), {});
  assert.equal((await store.lines.index()).length, 2, "both entries loaded");

  // The SDK move re-points every line of the subtree at the destination record.
  moved.record = destRec;
  child.record = destRec;
  fire("lineitem.moved", { collectionGuid: "other-col", lineItemGuid: "moved-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual((await store.lines.index()).map((/** @type {any} */ e) => e.page).sort(), ["note-rec-2", "note-rec-2"], "the moved line's and its child's entries carry the new page");
});

/** A linked line "moved-line" (entry "idx-1", AB-1) on record note-rec; destination record note-rec-2 in another collection (z6oh). @param {boolean} [movedBeforeOpen] the line already sits in note-rec-2 when the store opens, as after a reload over a stale index page */
async function movedLinkStore(movedBeforeOpen = false) {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  /** @type {any} */ const otherCol = { guid: "other-col", name: "Board B", config: MINIMAL_FIELDS({}), records: [{ guid: "note-rec-2", name: "N2", props: {} }] };
  const data = fakeData([dataCol, targetCol, otherCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.wireCol(otherCol);
  const destRec = otherCol.records[0];
  const moved = seam.mkLine(targetCol.records[0], { guid: "moved-line", segments: [] });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  const idx = seam.mkLine(linksRec, { guid: "idx-1", segments: [], props: { "jira.link": JSON.stringify({ line: "moved-line", page: "note-rec", key: "AB-1", title: "T-AB-1" }) } });
  if (movedBeforeOpen) moved.record = destRec;
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), {});
  return { store, seam, moved, idx, destRec, fire };
}

test("a refused index write on a moved line still names the new page in memory, with the old title (z6oh)", async () => {
  const { store, moved, idx, destRec } = await movedLinkStore();
  moved.record = destRec;
  idx.setMetaProperty = async () => false;
  assert.equal(await store.lines.add("moved-line", "AB-1", "New T"), false);
  const e = store.lines.index()[0];
  assert.equal(e.page, "note-rec-2", "memory names the page the line is on");
  assert.equal(e.title, "T-AB-1", "the title stays as on disk, so the next round re-indexes it");
});

test("trashing the old record keeps a link whose moved-line index write was refused; trashing the new one drops it (z6oh)", async () => {
  const { store, seam, moved, idx, destRec, fire } = await movedLinkStore();
  moved.record = destRec;
  idx.setMetaProperty = async () => false;
  fire("lineitem.moved", { collectionGuid: "other-col", lineItemGuid: "moved-line", source: { isLocal: true } });
  await tick();
  fire("record.updated", { collectionGuid: "target-col", recordGuid: "note-rec", trashed: true, source: { isLocal: true } });
  await tick();
  assert.deepEqual(store.lines.index().map((e) => [e.key, e.page]), [["AB-1", "note-rec-2"]], "the old record's trash leaves the moved link");
  assert.ok(seam.byGuid.get("idx-1"), "and its index line");
  fire("record.updated", { collectionGuid: "other-col", recordGuid: "note-rec-2", trashed: true, source: { isLocal: true } });
  await tick();
  assert.deepEqual(store.lines.index(), [], "the new record's trash drops it");
  assert.equal(seam.byGuid.get("idx-1"), undefined, "with its index line");
});

test("trashing a record re-indexes a link whose line already lives on another record instead of dropping it (z6oh)", async () => {
  const { store, idx, fire } = await movedLinkStore(true); // the index still names note-rec, the line sits on note-rec-2
  assert.equal(store.lines.index()[0].page, "note-rec");
  fire("record.updated", { collectionGuid: "target-col", recordGuid: "note-rec", trashed: true, source: { isLocal: true } });
  await tick();
  assert.deepEqual(store.lines.index().map((e) => [e.key, e.page]), [["AB-1", "note-rec-2"]], "the link moves to its page");
  assert.equal(JSON.parse(idx.props["jira.link"]).page, "note-rec-2", "and the disk follows");
});

// ---------------------------------------------------------------------------------------------
// A part rewrite never deletes a line that moved out of it meanwhile (by7.1, fadb, j6t).
// ---------------------------------------------------------------------------------------------

/**
 * A description write over one seeded ticket record (`seed` lines) and a user record outside it;
 * `hook(rec, user, seam, data)` runs once to script the user's concurrent move (by7.1).
 * @param {LineSeed[]} seed @param {(rec: any, user: any, seam: LineSeam, data: any) => void} hook
 */
async function describeWithMove(seed, hook) {
  const dataCol = dataColSeed();
  const tcol = ticketsColSeed([ticketRec("rec-1", "A-1")]);
  const data = fakeData([dataCol, tcol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(tcol);
  const rec = tcol.records[0];
  for (const o of seed) seam.mkLine(rec, o);
  /** @type {any} */ const user = { guid: "user-rec" };
  seam.wireRec(user);
  hook(rec, user, seam, data);
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => SITE });
  await store.tickets.upsert(jiraIssue("A-1"), own("h1", { description: "d1" }), { descriptionMd: "# Desc" });
  return { rec, user, seam };
}

/** The description marker seed line. @type {LineSeed} */
const D_MARK = { guid: "marker-1", props: { "jira.marker": "description" } };

/** Moves `guids` from `from` to the end of `to`; the first becomes a top-level line of `to`. @param {any} from @param {any} to @param {string[]} guids */
function moveLines(from, to, guids) {
  for (const g of guids) {
    const i = from.__lines.findIndex((/** @type {any} */ l) => l.guid === g);
    const [line] = from.__lines.splice(i, 1);
    if (g === guids[0]) line.record = to;
    to.__lines.push(line);
  }
}

test("a part line moved to another record during refresh is not deleted (by7.1)", async () => {
  const { user, seam } = await describeWithMove([D_MARK, { guid: "body-1" }], (rec, user, _seam, data) => {
    const get = data.getLineItem;
    let moved = false;
    data.getLineItem = async (/** @type {string} */ g) => {
      if (g === "body-1" && !moved) { moved = true; moveLines(rec, user, ["body-1"]); } // the user drags it away while refresh awaits the handle
      return get(g);
    };
  });
  assert.ok(seam.byGuid.has("body-1"), "the moved line still exists");
  assert.ok(user.__lines.some((/** @type {any} */ l) => l.guid === "body-1"), "the moved line stays in the user's record");
});

test("a part parent moved with its children after the snapshot keeps the whole subtree (by7.1)", async () => {
  const seed = [D_MARK, { guid: "p-1" }, { guid: "c-1", parentGuid: "p-1" }, { guid: "c-2", parentGuid: "c-1" }];
  const { user, seam } = await describeWithMove(seed, (rec, user) => {
    const read = rec.getLineItems;
    let n = 0;
    rec.getLineItems = async () => { const all = await read(); if (n++ === 0) moveLines(rec, user, ["p-1", "c-1", "c-2"]); return all; };
  });
  for (const g of ["p-1", "c-1", "c-2"]) assert.ok(seam.byGuid.has(g) && user.__lines.some((/** @type {any} */ l) => l.guid === g), `${g} survived in the user's record`);
});

test("a child whose part parent moved under another line is not deleted (fadb)", async () => {
  const seed = [{ guid: "user-note" }, D_MARK, { guid: "p-1" }, { guid: "c-1", parentGuid: "p-1" }];
  const { seam } = await describeWithMove(seed, (rec, _user, seam, data) => {
    const get = data.getLineItem;
    let moved = false;
    data.getLineItem = async (/** @type {string} */ g) => {
      if (g === "c-1" && !moved) { // the user drags p-1 (with c-1 below it) under their own line while the delete awaits
        moved = true;
        const p = seam.byGuid.get("p-1");
        p.parent_guid = "user-note";
        rec.__lines.splice(rec.__lines.indexOf(p), 1);
        rec.__lines.splice(1, 0, p);
      }
      return get(g);
    };
  });
  assert.ok(seam.byGuid.has("c-1"), "the child under the moved parent survives");
  assert.ok(seam.byGuid.has("p-1"), "the moved parent survives");
});

/** Seeds part root r-1 > p-1 > c-1 under the marker; while the delete awaits c-1, p-1 gets `newParent` ("" = top level) and moves in front of the marker (fadb). @param {string} newParent */
async function describeWithParentMovedTo(newParent) {
  const seed = [{ guid: "user-note" }, D_MARK, { guid: "r-1" }, { guid: "p-1", parentGuid: "r-1" }, { guid: "c-1", parentGuid: "p-1" }];
  return describeWithMove(seed, (rec, _user, seam, data) => {
    const get = data.getLineItem;
    let moved = false;
    data.getLineItem = async (/** @type {string} */ g) => {
      if (g === "c-1" && !moved) {
        moved = true;
        const p = seam.byGuid.get("p-1");
        p.parent_guid = newParent;
        rec.__lines.splice(rec.__lines.indexOf(p), 1);
        rec.__lines.splice(1, 0, p);
      }
      return get(g);
    };
  });
}

test("a child whose part parent was swapped for a line of the same chain length is not deleted (fadb)", async () => {
  const { seam } = await describeWithParentMovedTo("user-note"); // chain of c-1: [p-1, r-1] becomes [p-1, user-note]
  assert.ok(seam.byGuid.has("c-1"), "the child under the moved parent survives");
  assert.ok(seam.byGuid.has("p-1"), "the moved parent survives");
});

test("a child whose part parent moved to top level outside the part is not deleted (fadb)", async () => {
  const { seam } = await describeWithParentMovedTo(""); // chain of c-1: [p-1, r-1] becomes [p-1]
  assert.ok(seam.byGuid.has("c-1"), "the child under the moved parent survives");
  assert.ok(seam.byGuid.has("p-1"), "the moved parent survives");
});

test("a part line dragged above the marker in the same record is not deleted (by7.1)", async () => {
  const seed = [{ guid: "user-note" }, D_MARK, { guid: "body-1" }];
  const { rec, seam } = await describeWithMove(seed, (rec) => {
    const read = rec.getLineItems;
    let n = 0;
    rec.getLineItems = async () => {
      const all = await read();
      if (n++ === 0) { const i = rec.__lines.findIndex((/** @type {any} */ l) => l.guid === "body-1"); rec.__lines.unshift(...rec.__lines.splice(i, 1)); }
      return all;
    };
  });
  assert.ok(seam.byGuid.has("body-1") && rec.__lines[0].guid === "body-1", "the dragged line stays above the marker");
});

test("a line dragged into the part after the snapshot is not deleted (by7.1)", async () => {
  const seed = [{ guid: "user-note" }, D_MARK, { guid: "body-1" }];
  const { seam } = await describeWithMove(seed, (rec) => {
    const read = rec.getLineItems;
    let n = 0;
    rec.getLineItems = async () => {
      if (n++ === 1) { const i = rec.__lines.findIndex((/** @type {any} */ l) => l.guid === "user-note"); const [line] = rec.__lines.splice(i, 1); rec.__lines.splice(1, 0, line); } // the re-read after the insert finds the user's line inside the part
      return read();
    };
  });
  assert.ok(seam.byGuid.has("user-note"), "only what the snapshot held is deleted");
  assert.ok(!seam.byGuid.has("body-1"), "the part's own line is still replaced");
});

test("a nested line listed after the marker whose parent sits above it stays (j6t)", async () => {
  // Not pre-order: the child of a line above the marker is listed after it. Every line carries the record.
  const seed = [{ guid: "user-top" }, D_MARK, { guid: "user-child", parentGuid: "user-top" }, { guid: "body-1" }];
  const { seam } = await describeWithMove(seed, () => {});
  assert.ok(seam.byGuid.has("user-child"), "the nested line survives the description write");
  assert.ok(!seam.byGuid.has("body-1"), "the part's own line is still replaced");
});

test("openStore's off() removes every handler it registered (dcy)", async () => {
  const dataCol = dataColSeed();
  const data = fakeData([dataCol]);
  const { events, ons, offed } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), {});
  assert.ok(ons.length >= 10, `the store registers its listeners (saw ${ons.length})`);
  assert.equal(typeof store.off, "function", "openStore returns an off()");
  store.off();
  assert.deepEqual(offed.slice().sort(), ons.slice().sort(), "every id returned by on is passed to off");

  // Stubs without an off() and with no ids from on() must not break (ticket §5.1).
  const bare = await openNow(/** @type {any} */ (fakeData([dataColSeed()])), /** @type {any} */ ({ on: () => {} }), {});
  bare.off(); // must not throw
  const loose = await openNow(/** @type {any} */ (fakeData([dataColSeed()])), /** @type {any} */ ({ on: () => "h-x" }), {});
  loose.off(); // ids collected, events.off missing — must not throw
});

test("restoring a record indexes no line below the plugin marker, nested ones included (j6t)", async () => {
  const link = (/** @type {string} */ key) => [{ type: "linkobj", text: { link: `https://s.atlassian.net/browse/${key}`, title: key } }];
  const dataCol = dataColSeed();
  const targetCol = targetColSeed([{ guid: "rec-1", name: "note", props: {} }]);
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const rec = targetCol.records[0];
  seam.mkLine(rec, { guid: "user-top", segments: link("AB-1") });
  seam.mkLine(rec, { guid: "marker-1", props: { "jira.marker": "1" } });
  seam.mkLine(rec, { guid: "body-1" });
  seam.mkLine(rec, { guid: "body-child", parentGuid: "body-1", segments: link("AB-2") });
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), { getSite: () => "s.atlassian.net" });
  fire("record.updated", { collectionGuid: targetCol.guid, recordGuid: "rec-1", trashed: false, source: { isLocal: true } });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"]);
});

/**
 * One user line "user-line" and one index line "idx-<n>" per key, not yet opened by a store.
 * @param {{ segments?: any[], keys?: string[] }} [opts]
 */
function linkSeed({ segments = [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "Old T" } }], keys = ["AB-1"] } = {}) {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, targetCol]));
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  const note = targetCol.records[0];
  const line = seam.mkLine(note, { guid: "user-line", segments });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  const idx = keys.map((key, i) => seam.mkLine(linksRec, { guid: `idx-${i + 1}`, segments: [], props: { "jira.link": JSON.stringify({ line: "user-line", page: "note-rec", key, title: "Old T" }) } }));
  return { data, seam, line, note, idx };
}

/** A store over one linked user line and its index entry, with captured events. @param {string | (() => string)} site @param {{ segments?: any[], keys?: string[] }} [seed] */
async function linkedLine(site, seed) {
  const { data, seam, line, idx } = linkSeed(seed);
  const { events, fire } = captureEvents();
  const store = await openNow(data, /** @type {any} */ (events), { getSite: typeof site === "function" ? site : () => site });
  return { data, seam, line, store, fire, idx };
}

test("a deferred rewrite neither reads nor writes the line (22s.2)", async () => {
  const { data, line, store, fire } = await linkedLine("x.test");
  fire("lineitem.updated", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true }, getSegments: () => null, hasSegments: () => false });
  line.segments = null;
  let reads = 0;
  const get = data.getLineItem;
  data.getLineItem = async (/** @type {string} */ g) => { if (g === "user-line") reads++; return get(g); };
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  assert.equal(reads, 0);
  assert.equal(line.segments, null, "nothing was written inside the edit window");
});

test("a local edit after a site switch keeps the old-site entry (22s.8)", async () => {
  const { seam, line, store, fire } = await linkedLine("y.test");
  const edited = [...line.segments, { type: "text", text: " typed" }];
  fire("lineitem.updated", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true }, getSegments: () => edited, hasSegments: () => true });
  await tick();
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "the old-site entry stays in the index");
  assert.ok(seam.byGuid.get("idx-1"), "and so does its index line");
});

test("duplicate state lines read and write one canonical line (22s.1)", async () => {
  const dataCol = dataColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, targetColSeed()]));
  const seam = withLines(data);
  seam.wireCol(dataCol);
  const stateRec = dataCol.records.find((/** @type {any} */ r) => r.name === "state");
  seam.mkLine(stateRec, { guid: "s-2", props: { "jira.state": "1", "jira.round": 200, "jira.wm.links": 5 } });
  seam.mkLine(stateRec, { guid: "s-1", props: { "jira.state": "1", "jira.round": 100 } });
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), {});
  await store.state.setRound(300);
  assert.equal(await store.state.getRound(), 300);
  await store.state.setWatermark("links", null);
  assert.equal(await store.state.getWatermark("links"), null);
});

test("concurrent first state writes make one state line (22s.1)", async () => {
  const dataCol = dataColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, targetColSeed()]));
  const seam = withLines(data);
  seam.wireCol(dataCol);
  const stateRec = dataCol.records.find((/** @type {any} */ r) => r.name === "state");
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), {});
  await Promise.all([store.state.setRound(1), store.state.setReconciled(2)]);
  assert.equal(stateRec.__lines.length, 1);
});

// The creation path keeps the production 1.5 s duplicate-dedup wait, so it outlives the 500 ms default.
test("a failed hidden-collection save rejects openStore, and a scan miss resolves by guid (22s.6)", { timeout: 4_000 }, async () => {
  /** @param {boolean} saved @param {boolean} listed */
  const run = async (saved, listed) => {
    const data = /** @type {any} */ (fakeData([targetColSeed()]));
    const seeds = await data.getAllCollections();
    /** @type {any[]} */ const made = [];
    data.createCollection = async () => {
      /** @type {any} */ const c = { guid: `made-${made.length}`, name: "", config: { fields: [], custom: {} }, records: [] };
      c.getGuid = () => c.guid;
      c.getName = () => c.name;
      c.getConfiguration = () => c.config;
      c.saveConfiguration = async (/** @type {any} */ conf) => (saved ? ((c.config = conf), true) : false);
      c.getAllRecords = async () => ((c.scanned = true), c.records); // only a resolved data collection is scanned for its records
      c.createRecord = () => null;
      made.push(c);
      return c;
    };
    let calls = 0;
    data.getAllCollections = async () => (++calls > 3 || listed ? [...seeds, ...made] : seeds); // the first scans after the save miss the new collection
    return { opened: openNow(data, /** @type {any} */ ({ on: () => {} }), {}), made };
  };
  const [failed, missed] = await Promise.all([run(false, true), run(true, false)]); // both wait 1.5 s at once
  const [failure, store] = await Promise.all([failed.opened.then(() => null, (e) => e), missed.opened]);
  assert.match(String(failure?.message), /hidden Jira collection could not be set up/);
  assert.ok(store);
  assert.equal(missed.made.length, 1);
  assert.equal(missed.made[0].scanned, true, "the store resolved the new collection by its guid");
});

test("a state record that could not be made is looked up again (kr0)", async () => {
  const dataCol = dataColSeed();
  dataCol.records = dataCol.records.filter((/** @type {any} */ r) => r.name !== "state");
  const data = /** @type {any} */ (fakeData([dataCol, targetColSeed()]));
  withLines(data).wireCol(dataCol);
  const create = dataCol.createRecord;
  let refusals = 4; // one at open, two at the embed self-check (kvl7.10: its state record and its state line lookup), one at the first write
  dataCol.createRecord = (/** @type {string} */ name) => (refusals-- > 0 ? null : create(name));
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), {});
  assert.equal(await store.state.setRound(1), false);
  assert.equal(await store.state.setRound(2), true);
  assert.equal(await store.state.getRound(), 2);
});

test("a lower-guid data collection that appears later becomes the store's (29g)", async () => {
  const late = dataColSeed();
  late.guid = "data-aaa";
  const data = /** @type {any} */ (fakeData([dataColSeed(), late, targetColSeed()]));
  const seam = withLines(data);
  for (const c of [late]) seam.wireCol(c);
  seam.wireCol((await data.getAllCollections())[0]);
  let visible = false;
  const all = data.getAllCollections;
  data.getAllCollections = async () => (await all()).filter((/** @type {any} */ c) => visible || c.guid !== "data-aaa");
  const cap = captureEvents();
  const store = await openNow(data, /** @type {any} */ (cap.events), {});
  visible = true;
  cap.fire("collection.updated", { collectionGuid: "data-aaa", source: { isLocal: false } });
  await new Promise((r) => setTimeout(r, 0));
  await store.state.setRound(7);
  const lateState = late.records.find((/** @type {any} */ r) => r.name === "state");
  assert.ok(lateState.__lines.some((/** @type {any} */ l) => l.props["jira.round"] === 7));
});

// ---------------------------------------------------------------------------------------------
// Every marked hidden collection is plugin data, also one made after load (thymer-jira-kvl7.20).
// ---------------------------------------------------------------------------------------------

/**
 * A store over `cols` (visible from load) and `late` collections that getAllCollections lists only after reveal().
 * @param {{ cols?: any[], late?: any[] }} [o]
 */
async function lateStore({ cols = [], late = [] } = {}) {
  const dataCol = dataColSeed();
  const all = [dataCol, ...cols, ...late];
  const data = /** @type {any} */ (fakeData(all));
  const seam = withLines(data);
  for (const c of all) seam.wireCol(c);
  let revealed = false;
  const list = data.getAllCollections;
  data.getAllCollections = async () => (await list()).filter((/** @type {any} */ c) => revealed || !late.includes(c));
  const cap = captureEvents();
  const store = await openNow(data, /** @type {any} */ (cap.events), { getSite: () => SITE });
  return { store, data, seam, dataCol, fire: cap.fire, reveal: () => { revealed = true; } };
}
/** A "Jira tickets" seed under another guid. @param {string} guid @param {any[]} [records] @returns {any} */
const ticketsColAt = (guid, records = [ticketRec(`${guid}-rec`, "A-1")]) => ({ ...ticketsColSeed(records), guid });
/** A "Jira data" seed under another guid, its state and links records under their own guids. @param {string} guid @returns {any} */
const dataColAt = (guid) => ({ ...dataColSeed(), guid, records: [{ guid: `${guid}-state`, name: "state", props: {} }, { guid: `${guid}-links`, name: "links", props: {} }] });
/** A local line event. @param {string} collectionGuid @param {string} recordGuid @param {string} lineItemGuid */
const localLineEvent = (collectionGuid, recordGuid, lineItemGuid) => ({ collectionGuid, recordGuid, lineItemGuid, source: { isLocal: true }, hasSegments: () => true, getSegments: () => null });
/** @param {any} seam @param {any} col @param {string} guid */
const lineOf = (seam, col, guid) => seam.mkLine(col.records[0], { guid, segments: [{ type: "text", text: "A-2 says hi" }] });

for (const guid of ["tickets-zzz", "aaa-tickets"]) { // above and below the "Jira data" guid (F20-1)
  test(`a "Jira tickets" made by another device after load is plugin data: ${guid} (kvl7.20)`, async () => {
    const late = ticketsColAt(guid);
    const { store, seam, fire, reveal } = await lateStore({ late: [late] });
    const line = lineOf(seam, late, "late-line");
    assert.equal(store.lines.isHidden(guid), false, "unknown before the other device makes it");
    reveal();
    fire("collection.created", { collectionGuid: guid, json: { custom: { jira_tickets: true } }, source: { isLocal: false } });
    assert.equal(store.lines.isHidden(guid), true, "at once: its json carries the marker (F20-1)");
    fire("record.created", { collectionGuid: guid, recordGuid: late.records[0].guid, source: { isLocal: false } });
    fire("lineitem.updated", localLineEvent(guid, late.records[0].guid, "late-line"));
    await tick();
    assert.equal(store.lines.isHidden(guid), true);
    assert.equal(await store.lines.eligibleForPaste(line.guid), false);
  });
}

test("a marked collection seen only through record and line events is hidden, with no collection event (kvl7.20 F20-4)", async () => {
  const late = ticketsColAt("tickets-zzz");
  const { store, seam, fire, reveal } = await lateStore({ late: [late] });
  const line = lineOf(seam, late, "late-line");
  reveal();
  fire("record.created", { collectionGuid: "tickets-zzz", recordGuid: late.records[0].guid, source: { isLocal: false } });
  fire("lineitem.updated", localLineEvent("tickets-zzz", late.records[0].guid, "late-line"));
  await tick();
  assert.equal(store.lines.isHidden("tickets-zzz"), true);
  assert.equal(await store.lines.eligibleForPaste(line.guid), false);
});

test("a line event alone classifies its unknown collection and owns its record (kvl7.20 F20-4)", async () => {
  const late = ticketsColAt("tickets-zzz");
  const { store, seam, fire, reveal } = await lateStore({ late: [late] });
  const line = lineOf(seam, late, "late-line");
  reveal();
  fire("lineitem.updated", localLineEvent("tickets-zzz", late.records[0].guid, "late-line"));
  await tick();
  assert.equal(store.lines.isHidden("tickets-zzz"), true);
  assert.equal(await store.lines.eligibleForPaste(line.guid), false, "the record is plugin-owned");
});

test("the own first upsert hides the new tickets collection at once (kvl7.20 F20-2)", { timeout: 4_000 }, async () => {
  const data = /** @type {any} */ (fakeData([dataColSeed()]));
  /** @type {any[]} */ const made = [];
  const all = data.getAllCollections;
  data.getAllCollections = async () => [...(await all()), ...made];
  const getRecord = data.getRecord;
  data.getRecord = (/** @type {string} */ g) => getRecord(g) ?? made.flatMap((c) => c.records).find((/** @type {any} */ r) => r.guid === g) ?? null;
  data.createCollection = async () => {
    /** @type {any} */ const c = { guid: `made-${made.length}`, name: "", config: { fields: [], custom: {} }, records: [] };
    c.getGuid = () => c.guid;
    c.getName = () => c.name;
    c.getConfiguration = () => c.config;
    c.saveConfiguration = async (/** @type {any} */ conf) => ((c.config = conf), true);
    c.getAllRecords = async () => c.records;
    c.createRecord = (/** @type {string} */ name) => {
      /** @type {any} */ const r = { guid: `made-rec-${c.records.length}`, name, props: {}, getLineItems: async () => [] };
      r.getName = () => r.name;
      r.prop = (/** @type {string} */ label) => ({ set: (/** @type {any} */ v) => { r.props[label] = v; }, text: () => (typeof r.props[label] === "string" ? r.props[label] : null) });
      c.records.push(r);
      return r.guid;
    };
    made.push(c);
    return c;
  };
  const cap = captureEvents();
  const store = await openNow(data, /** @type {any} */ (cap.events), { getSite: () => SITE });
  assert.equal(store.lines.isHidden("made-0"), false);
  await store.tickets.upsert(jiraIssue("A-1"), own("h1"), {});
  assert.equal(store.lines.isHidden("made-0"), true, "hidden before any event of the collection is read");
});

test("a collection event of a known winner does not re-resolve; a lower-guid winner does (kvl7.20 F20-3)", async () => {
  const { dataCol, fire, reveal } = await lateStore({ cols: [ticketsColSeed()], late: [ticketsColAt("aaa-tickets", [])] });
  let resolves = 0;
  const records = dataCol.getAllRecords;
  dataCol.getAllRecords = async () => { resolves++; return records(); };
  const upd = (/** @type {string} */ guid, /** @type {string} */ marker) => fire("collection.updated", { collectionGuid: guid, json: { custom: { [marker]: true } }, source: { isLocal: true } });
  upd("tickets-col", "jira_tickets");
  upd("data-col", "jira_data");
  fire("collection.updated", { collectionGuid: "tickets-col", source: { isLocal: true } }); // no json: looked up
  await tick();
  assert.equal(resolves, 0, "an own save, rename or config edit changes no winner");
  reveal();
  upd("aaa-tickets", "jira_tickets");
  await tick();
  assert.ok(resolves > 0, "a lower-guid tickets collection becomes the winner");
});

for (const [marker, guid, make] of /** @type {Array<[string, string, (g: string) => any]>} */ ([["jira_tickets", "aaa-tickets", (g) => ticketsColAt(g, [])], ["jira_data", "data-aaa", dataColAt]])) {
  test(`a lower-guid ${marker} collection the event gate saw first still becomes the winner (kvl7.20 F20-3)`, async () => {
    const late = make(guid);
    const { dataCol, fire, reveal } = await lateStore({ cols: [ticketsColSeed()], late: [late] });
    let resolves = 0;
    const records = dataCol.getAllRecords;
    dataCol.getAllRecords = async () => { resolves++; return records(); };
    reveal();
    fire("lineitem.updated", localLineEvent(guid, "none", "none")); // the gate files the guid as hidden: it is known now
    await tick();
    assert.equal(resolves, 0);
    fire("collection.updated", { collectionGuid: guid, json: { custom: { [marker]: true } }, source: { isLocal: false } });
    await tick();
    assert.ok(resolves > 0, "known but lower than the winner of its marker");
  });
}

test("a loser duplicate of the tickets collection is plugin data too, and the id map keeps the winner's records (kvl7.20)", async () => {
  const winner = ticketsColAt("tickets-a", [ticketRec("w-1", "A-1")]);
  const loser = ticketsColAt("tickets-b", [ticketRec("l-1", "A-1"), ticketRec("l-2", "B-2")]);
  const { store, seam, fire } = await lateStore({ cols: [winner, loser] });
  const line = lineOf(seam, loser, "loser-line");
  assert.equal(store.lines.isHidden("tickets-b"), true);
  assert.equal(await store.lines.eligibleForPaste(line.guid), false);
  assert.equal(store.tickets.guidOf("A-1"), "w-1");
  assert.equal(store.tickets.guidOf("B-2"), null);
  fire("lineitem.updated", localLineEvent("tickets-b", "l-1", "loser-line")); // hidden: no paste or index work, no throw
  await tick();
});

test("a loser duplicate of the data collection is plugin data too (kvl7.20)", async () => {
  const loser = dataColAt("data-zzz");
  const { store, seam } = await lateStore({ cols: [loser] });
  const line = lineOf(seam, loser, "loser-line");
  assert.equal(store.lines.isHidden("data-zzz"), true);
  assert.equal(await store.lines.eligibleForPaste(line.guid), false);
});

test("a user note's line stays eligible and eligibleForPaste reads no collections (kvl7.20)", async () => {
  const { store, seam, data } = await lateStore({ cols: [targetColSeed()] });
  const note = (await data.getAllCollections()).find((/** @type {any} */ c) => c.guid === "target-col");
  const line = lineOf(seam, note, "note-line");
  let reads = 0;
  const read = data.getAllCollections;
  data.getAllCollections = async () => { reads++; return read(); };
  assert.equal(await store.lines.eligibleForPaste(line.guid), true);
  assert.equal(reads, 0);
});

test("lines.write puts the text on an eligible line as a self write; a missing line, a changed text or a hidden record's line is refused (kvl7.18 F1, F2)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  const line = note.__lines.find((/** @type {any} */ l) => l.guid === "u3");
  assert.equal(await store.lines.write("u3", "!jira"), true);
  assert.deepEqual(line.segments, [{ type: "text", text: "!jira" }]);
  assert.equal(store.lines.isSelfWrite("u3", line.segments), true, "the echo is the plugin's own write");
  assert.deepEqual(seam.writes, ["segments u3"]);
  assert.equal(await store.lines.write("no-such-line", "!jira"), false);

  const loser = dataColAt("data-zzz");
  const hidden = await lateStore({ cols: [loser] });
  const inHidden = lineOf(hidden.seam, loser, "loser-line");
  hidden.seam.writes.length = 0;
  assert.equal(await hidden.store.lines.eligibleForPaste("loser-line"), false);
  assert.equal(await hidden.store.lines.write("loser-line", "!jira"), false);
  assert.deepEqual(inHidden.segments, [{ type: "text", text: "A-2 says hi" }], "the hidden record's line is untouched");
  assert.deepEqual(hidden.seam.writes, []);
});

test("an unknown unmarked collection is classified once and its lines stay eligible (kvl7.20 F20-4)", async () => {
  const user = { guid: "user-late", name: "Notes", config: MINIMAL_FIELDS({}), records: [{ guid: "user-rec", name: "N", props: {} }] };
  const { store, seam, data, fire, reveal } = await lateStore({ late: [user] });
  const line = lineOf(seam, user, "user-line");
  reveal();
  let reads = 0;
  const read = data.getAllCollections;
  data.getAllCollections = async () => { reads++; return read(); };
  fire("lineitem.updated", localLineEvent("user-late", "user-rec", "user-line"));
  fire("lineitem.updated", localLineEvent("user-late", "user-rec", "user-line"));
  await tick();
  assert.equal(reads, 1, "two events of one tick share one classifying read");
  fire("lineitem.updated", localLineEvent("user-late", "user-rec", "user-line"));
  await tick();
  assert.equal(reads, 1, "a classified collection is never read again");
  assert.equal(store.lines.isHidden("user-late"), false);
  assert.equal(await store.lines.eligibleForPaste(line.guid), true);
});

test("expiring drops expired entries once it grows past 1,000 (hzp)", () => {
  let t = 0;
  const m = expiring(10, () => t);
  for (let i = 0; i < 1001; i++) m.set(`k${i}`, i);
  t = 10;
  m.set("fresh", 1);
  assert.equal(m.size, 1);
  assert.equal(m.get("fresh"), 1);
  t = 20;
  assert.equal(m.get("fresh"), undefined, "an expired entry reads as absent");
});

test("a watermark and its fingerprint are written in one call (765)", async () => {
  const dataCol = dataColSeed();
  const data = fakeData([dataCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), {});
  await store.state.setRound(1); // makes the state line
  const line = dataCol.records.find((/** @type {any} */ r) => r.name === "state").__lines[0];
  /** @type {any[]} */ const calls = [];
  const one = line.setMetaProperty, many = line.setMetaProperties;
  line.setMetaProperty = (/** @type {string} */ k, /** @type {any} */ v) => (calls.push([k]), one(k, v));
  line.setMetaProperties = (/** @type {Record<string, any>} */ p) => (calls.push(Object.keys(p)), many(p));
  await store.state.setWatermark("t1", 5, "fp");
  assert.deepEqual(calls, [["jira.wm.t1", "jira.fp.t1", "jira.behind.t1"]]);
  assert.deepEqual(await store.state.getWatermark("t1"), { wm: 5, fp: "fp" });
  await store.state.setWatermark("t1", 5, "fp", 0);
  assert.deepEqual(await store.state.getWatermark("t1"), { wm: 5, fp: "fp", behind: 0 }, "0 is a mark: from the start (5yr4)");
  await store.state.setWatermark("t1", 5, "fp");
  assert.deepEqual(await store.state.getWatermark("t1"), { wm: 5, fp: "fp" });
});

test("a state read during a reload reaches the new data collection afterwards (klh)", async () => {
  const oldCol = dataColSeed();
  const data = fakeData([oldCol]);
  const seam = withLines(data);
  seam.wireCol(oldCol);
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), {});
  await store.state.setRound(1);
  // Another device's data collection with a lower guid wins (k43); it holds round 2.
  /** @type {any} */ const newCol = { guid: "a-data-col", name: "Jira data", config: MINIMAL_FIELDS({ jira_data: true }), records: [{ guid: "state-2", name: "state", props: {} }, { guid: "links-2", name: "links", props: {} }] };
  fakeData([newCol]);
  seam.wireCol(newCol);
  seam.mkLine(newCol.records[0], { props: { "jira.state": "1", "jira.round": 2 } });
  (await data.getAllCollections()).push(newCol);
  fire("reload", {});
  void store.state.getRound(); // a read in the same tick as the reload
  await tick();
  assert.equal(await store.state.getRound(), 2);
});

/** Makes every line a record creates from now on refuse its meta writes, like the SDK's boolean false. @param {any} rec */
const refuseMetaOnCreate = (rec) => {
  const create = rec.createLineItem;
  rec.createLineItem = async (/** @type {any[]} */ ...a) => { const l = await create(...a); if (l) { l.setMetaProperty = async () => false; } return l; };
};

/** A store with one user line AB-1 and, unless `bare`, a seeded index line "idx-1" for it. @param {{ title?: string, bare?: boolean }} [o] */
async function indexedStore(o = {}) {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.mkLine(targetCol.records[0], { guid: "user-line", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: o.title ?? "Old T" } }] });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  const idx = o.bare ? null : seam.mkLine(linksRec, { guid: "idx-1", segments: [], props: { "jira.link": JSON.stringify({ line: "user-line", page: "note-rec", key: "AB-1", title: "Old T" }) } });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });
  return { store, seam, dataCol, targetCol, linksRec, idx, data };
}

test("add reports a refused write on an existing index line and keeps the old title in memory (zwfn)", async () => {
  const { store, idx } = await indexedStore();
  /** @type {any} */ (idx).setMetaProperty = async () => false;
  assert.equal(await store.lines.add("user-line", "AB-1", "New T"), false);
  assert.equal((await store.lines.index())[0].title, "Old T", "memory keeps what the disk holds, so the next round sees the lag and retries");
});

test("a refused index write on a title change is retried by the next rewrite (zwfn)", async () => {
  const { store, idx } = await indexedStore();
  const real = /** @type {any} */ (idx).setMetaProperty;
  /** @type {any} */ (idx).setMetaProperty = async () => false;
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  /** @type {any} */ (idx).setMetaProperty = real;
  const e = (await store.lines.index())[0];
  assert.equal(await store.lines.rewrite("user-line", "AB-1", e.title, "New T"), "written", "the line shows New T, the index lags: re-index, no detach");
  assert.equal(JSON.parse(/** @type {any} */ (idx).props["jira.link"]).title, "New T");
  const after = (await store.lines.index())[0];
  assert.equal(after.title, "New T");
  assert.notEqual(after.off, true);
});

test("a reopened store over a stale index title re-indexes instead of detaching (zwfn)", async () => {
  const { store, idx, data } = await indexedStore();
  /** @type {any} */ (idx).setMetaProperty = async () => false;
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  assert.equal(JSON.parse(/** @type {any} */ (idx).props["jira.link"]).title, "Old T", "the disk is stale");
  /** @type {any} */ (idx).setMetaProperty = async (/** @type {string} */ k, /** @type {any} */ v) => ((/** @type {any} */ (idx).props[k] = v), true);
  const again = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });
  const e = (await again.lines.index())[0];
  assert.equal(e.title, "Old T");
  assert.equal(await again.lines.rewrite("user-line", "AB-1", e.title, "New T"), "written");
  assert.equal(JSON.parse(/** @type {any} */ (idx).props["jira.link"]).title, "New T");
  assert.notEqual((await again.lines.index())[0].off, true);
});

test("rewrite defers when the off flag could not be written, and the entry stays on (1lq)", async () => {
  const { store, idx } = await indexedStore({ title: "User T" }); // the user renamed it: detached as off
  /** @type {any} */ (idx).setMetaProperty = async () => false;
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
  assert.deepEqual((await store.lines.index()).map((e) => e.key), ["AB-1"], "the flag is restored with the failed write");
});

test("rewrite defers when its index write was refused (1lq)", async () => {
  const { store, idx } = await indexedStore();
  /** @type {any} */ (idx).setMetaProperty = async () => false;
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "deferred");
});

test("state, link and part marker lines carry their meta from creation when every later meta write is refused (0mcz)", async () => {
  const noteCol = targetColSeed();
  const { store, seam, dataCol, tcol } = await ticketStore({ records: [ticketRec("rec-1", "A-1", { "Jira hash": "old-hash" })], extra: [noteCol] });
  const stateRec = dataCol.records.find((/** @type {any} */ r) => r.name === "state");
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  for (const rec of [stateRec, linksRec, tcol.records[0]]) refuseMetaOnCreate(rec);
  seam.mkLine(noteCol.records[0], { guid: "user-line", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "T" } }] });
  assert.equal(await store.state.setRound(1), true, "the state line is created tagged");
  assert.equal(await store.lines.add("user-line", "AB-1", "T"), true, "the link line is created tagged");
  await store.tickets.upsert(jiraIssue("A-1"), own("new-hash", { description: "d", comments: "c" }), { descriptionMd: "# Desc", commentsMd: "# C" });
  assert.equal(stateRec.__lines[0].props["jira.state"], "1");
  assert.equal(JSON.parse(linksRec.__lines[0].props["jira.link"]).key, "AB-1");
  assert.deepEqual(tcol.records[0].__lines.filter((/** @type {any} */ l) => l.props["jira.marker"] != null).map((/** @type {any} */ l) => l.props["jira.marker"]), ["description", "comments"], "the marker lines are created tagged");
});

// ---------------------------------------------------------------------------------------------
// The result-note writer (thymer-jira-kvl7.7): one linkobj line per ticket under the marker, in query order.
// ---------------------------------------------------------------------------------------------

const RKEY = "jira.rkey";
/** @param {string} k */
const rurl = (k) => `https://${SITE}/browse/${k}`;
/** A result entry; no title means keep the shown one. @param {string} k @param {string} [title] */
const entry = (k, title) => ({ key: k, url: rurl(k), ...(title === undefined ? {} : { title }) });
/** The one linkobj segment list of a result line. @param {string} k @param {string} title */
const rsegs = (k, title) => [{ type: "linkobj", text: { link: rurl(k), title } }];

/** A note holding `seed`, a store over it and the line seam. @param {LineSeed[]} seed @param {any} [events] */
async function resultRig(seed, events = { on: () => {} }) {
  const dataCol = dataColSeed();
  const noteCol = targetColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, noteCol]));
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(noteCol);
  const note = noteCol.records[0];
  for (const o of seed) seam.mkLine(note, o);
  const store = await openNow(data, events, { getSite: () => SITE });
  seam.writes.length = 0; // the startup self-check's own writes (kvl7.10)
  return { store, note, seam, data };
}
/** The user's seed lines: a line with a child, then a plain one. @type {LineSeed[]} */
const USER_LINES = [{ guid: "u1", segments: [{ type: "text", text: "keep" }], props: { "x.y": 1 } }, { guid: "u2", parentGuid: "u1", segments: [] }, { guid: "u3", segments: [{ type: "text", text: "tail" }] }];
/** Every line above the first marker, in full. @param {any} note */
const aboveMarker = (note) => {
  const at = note.__lines.findIndex((/** @type {any} */ l) => l.props["jira.marker"] != null);
  return JSON.parse(JSON.stringify((at < 0 ? note.__lines : note.__lines.slice(0, at)).map((/** @type {any} */ l) => ({ guid: l.guid, parent: l.parent_guid, segments: l.segments, props: l.props }))));
};
/** The result keys of the top-level lines, in display order. @param {any} note */
const resultKeys = (note) => note.__lines.filter((/** @type {any} */ l) => l.parent_guid === "" && l.props[RKEY] != null).map((/** @type {any} */ l) => l.props[RKEY]);
/** The result line of a key. @param {any} note @param {string} k */
const resultLine = (note, k) => note.__lines.find((/** @type {any} */ l) => l.props[RKEY] === k);

test("a result write leaves every line above the marker byte-equal after a create, an update and a delete (kvl7.7)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  const before = aboveMarker(note);
  assert.equal(before.length, 3);
  assert.deepEqual(await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]), { keys: ["A-1", "A-2"], changed: 2 });
  assert.equal(note.__lines[3].props["jira.marker"], "results", "the marker sits below the last user line");
  assert.equal(note.__lines[3].segments[0].text, "— Jira query results (updated by the plugin) —");
  assert.deepEqual(aboveMarker(note), before, "after a create");
  await store.results.write("note-rec", [entry("A-1", "T1 new"), entry("A-2", "T2")]);
  assert.deepEqual(aboveMarker(note), before, "after an update");
  await store.results.write("note-rec", [entry("A-2", "T2")]);
  assert.deepEqual(aboveMarker(note), before, "after a delete");
  assert.deepEqual(note.__lines.slice(3).map((/** @type {any} */ l) => l.props["jira.marker"] ?? l.props[RKEY]), ["results", "A-2"]);
  assert.deepEqual(resultLine(note, "A-2").segments, rsegs("A-2", "T2"));
});

test("a result write with no entries and no marker writes nothing (kvl7.7)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  assert.deepEqual(await store.results.write("note-rec", []), { keys: [], changed: 0 });
  assert.deepEqual(seam.writes, []);
  assert.equal(note.__lines.length, 3);
});

test("a result write reports its changes: two creates and a delete are 3, an unchanged write is 0 (kvl7.26)", async () => {
  const { store } = await resultRig(USER_LINES);
  assert.equal((await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")])).changed, 2, "the marker is not a result line");
  assert.equal((await store.results.write("note-rec", [entry("A-2", "T2"), entry("B-1", "T3"), entry("B-2", "T4")])).changed, 3);
  assert.equal((await store.results.write("note-rec", [entry("A-2", "T2"), entry("B-1", "T3"), entry("B-2", "T4")])).changed, 0);
  assert.equal((await store.results.write("note-rec", [entry("A-2", "T2 new"), entry("B-1", "T3"), entry("B-2", "T4")])).changed, 1, "an update");
  assert.equal((await store.results.write("note-rec", [entry("B-2", "T4"), entry("A-2", "T2 new"), entry("B-1", "T3")])).changed, 1, "a move");
});

test("new keys land in query order and a reordered list moves the lines instead of recreating them (kvl7.7)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2"), entry("A-3", "T3")]);
  assert.deepEqual(resultKeys(note), ["A-1", "A-2", "A-3"]);
  const guids = ["A-1", "A-2", "A-3"].map((k) => resultLine(note, k).guid);
  seam.writes.length = 0;
  await store.results.write("note-rec", [entry("A-3", "T3"), entry("A-1", "T1"), entry("A-2", "T2")]);
  assert.deepEqual(resultKeys(note), ["A-3", "A-1", "A-2"]);
  assert.deepEqual(["A-1", "A-2", "A-3"].map((k) => resultLine(note, k).guid), guids, "the same lines, not new ones");
  assert.ok(seam.writes.length > 0 && seam.writes.every((w) => w.startsWith("move ")), `only moves: ${seam.writes}`);
});

test("one entry that goes down or up a 50-line list costs one line move (dmkt)", async () => {
  const { store, note, seam } = await resultRig([]);
  const list = Array.from({ length: 50 }, (_, i) => entry(`A-${i}`, "T"));
  await store.results.write("note-rec", list);
  for (const { next, what } of [{ next: [...list.slice(1), list[0]], what: "first to last" }, { next: list, what: "last to first" }]) {
    seam.writes.length = 0;
    assert.equal((await store.results.write("note-rec", next)).changed, 1, what);
    assert.equal(seam.writes.filter((w) => w.startsWith("move ")).length, 1, what);
    assert.deepEqual(resultKeys(note), next.map((e) => e.key), what);
  }
});

test("random reorders with new and gone keys end in the wanted order and move only the lines outside a longest kept run (dmkt)", async () => {
  const { store, note, seam } = await resultRig([]);
  let seed = 1;
  const rnd = (/** @type {number} */ n) => (seed = (seed * 48271) % 2147483647) % n;
  /** @type {string[]} */ let shown = [];
  for (let round = 0; round < 100; round++) {
    const pool = Array.from({ length: 10 }, (_, i) => `A-${i}`);
    const keys = Array.from({ length: rnd(11) }, () => pool.splice(rnd(pool.length), 1)[0]);
    // The longest run of kept lines that already is in wanted order, by the quadratic method.
    const at = shown.map((k) => keys.indexOf(k)).filter((p) => p >= 0);
    /** @type {number[]} */ const run = [];
    for (const [i, p] of at.entries()) run[i] = 1 + Math.max(0, ...run.filter((_, j) => at[j] < p));
    seam.writes.length = 0;
    await store.results.write("note-rec", keys.map((k) => entry(k, "T")));
    assert.deepEqual(resultKeys(note), keys, `round ${round}`);
    assert.equal(seam.writes.filter((w) => w.startsWith("move ")).length, at.length - Math.max(0, ...run), `round ${round}: ${shown} to ${keys}`);
    shown = keys;
  }
});

test("a user line and a gone line between two kept lines cause no move (dmkt)", async () => {
  const { store, note, seam } = await resultRig([]);
  await store.results.write("note-rec", [entry("A-1", "T"), entry("A-2", "T"), entry("A-3", "T")]);
  seam.mkLine(note, { guid: "between", after: resultLine(note, "A-1").guid, segments: [{ type: "text", text: "mine" }] });
  seam.writes.length = 0;
  await store.results.write("note-rec", [entry("A-1", "T"), entry("A-3", "T")]);
  assert.deepEqual(seam.writes.filter((w) => w.startsWith("move ")), []);
});

test("a key that left the entries loses its line and child; a duplicate goes; a foreign line stays; a moved line keeps its child (kvl7.7)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  const a1 = resultLine(note, "A-1"), a2 = resultLine(note, "A-2");
  seam.mkLine(note, { guid: "c2", parentGuid: a2.guid, after: a2.guid, segments: [{ type: "text", text: "child of A-2" }] });
  seam.mkLine(note, { guid: "c1", parentGuid: a1.guid, after: a1.guid, segments: [{ type: "text", text: "child of A-1" }] });
  seam.mkLine(note, { guid: "dup", segments: rsegs("A-1", "T1"), props: { [RKEY]: "A-1" } });
  seam.mkLine(note, { guid: "foreign", segments: [{ type: "text", text: "not ours" }] });
  const foreign = JSON.stringify(seam.byGuid.get("foreign").segments);
  // A-2 left, A-1 moves behind the new A-3: its child c1 moves along.
  await store.results.write("note-rec", [entry("A-3", "T3"), entry("A-1", "T1")]);
  assert.deepEqual(resultKeys(note), ["A-3", "A-1"]);
  for (const g of ["c2", "dup", a2.guid]) assert.equal(seam.byGuid.has(g), false, `${g} is gone`);
  assert.equal(seam.byGuid.has("c1"), true, "the moved line keeps its child");
  assert.equal(seam.byGuid.get("c1").parent_guid, a1.guid);
  assert.equal(note.__lines[note.__lines.indexOf(a1) + 1].guid, "c1", "the child follows its parent");
  assert.equal(JSON.stringify(seam.byGuid.get("foreign").segments), foreign, "a top-level line the plugin did not write is untouched");
});

test("a title change writes once through replaceSegments; an identical write and a titleless entry write nothing (kvl7.7)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1")]);
  const line = resultLine(note, "A-1");
  seam.writes.length = 0;
  await store.results.write("note-rec", [entry("A-1", "T2")]);
  assert.deepEqual(seam.writes, [`segments ${line.guid}`]);
  assert.deepEqual(line.segments, rsegs("A-1", "T2"));
  assert.equal(store.lines.isSelfWrite(line.guid, line.segments), true, "the echo is a self write");
  seam.writes.length = 0;
  await store.results.write("note-rec", [entry("A-1", "T2")]);
  await store.results.write("note-rec", [entry("A-1")]);
  assert.deepEqual(seam.writes, [], "no SDK write for an identical entry list or a missing title");
  assert.deepEqual(line.segments, rsegs("A-1", "T2"), "the shown title is kept");
});

test("a missing or trashed note answers { gone: true } and writes nothing (kvl7.7)", async () => {
  const { store, seam, data } = await resultRig(USER_LINES);
  assert.deepEqual(await store.results.write("no-such-note", [entry("A-1", "T1")]), { gone: true });
  assert.deepEqual(await store.results.read("no-such-note"), { gone: true });
  assert.deepEqual([store.results.gone("note-rec"), store.results.gone("no-such-note")], [false, true]);
  data.getRecord = () => null; // trash() makes getRecord answer null
  assert.equal(store.results.gone("note-rec"), true);
  assert.deepEqual(await store.results.write("note-rec", [entry("A-1", "T1")]), { gone: true });
  assert.deepEqual(seam.writes, []);
});

test("results.read lists the keys of the region and writes nothing (kvl7.7)", async () => {
  const { store, seam } = await resultRig(USER_LINES);
  assert.deepEqual(await store.results.read("note-rec"), { keys: [], lines: [] });
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  seam.writes.length = 0;
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-1", "A-2"], lines: ["A-1", "A-2"] });
  assert.deepEqual(seam.writes, []);
});

test("a result delete that resolves false throws (by7.3)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  resultLine(note, "A-2").delete = async () => false;
  await assert.rejects(store.results.write("note-rec", [entry("A-1", "T1")]), /could not be deleted/);
});

test("a result line the user moved above the marker before the deletes is not deleted (by7.1)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  const read = note.getLineItems;
  let n = 0;
  note.getLineItems = async () => {
    if (n++ === 1) { const l = resultLine(note, "A-2"); note.__lines.splice(note.__lines.indexOf(l), 1); note.__lines.unshift(l); } // the user drags it out between the two reads
    return read();
  };
  await store.results.write("note-rec", [entry("A-1", "T1")]);
  assert.equal(note.__lines[0].props[RKEY], "A-2", "the dragged line stays where the user put it");
});

test("a result line above the marker and a keyless line below it are never read as results (kvl7.7)", async () => {
  const { store, note, seam } = await resultRig([
    { guid: "above", segments: rsegs("Z-9", "mine"), props: { [RKEY]: "Z-9" } },
    { guid: "mk", props: { "jira.marker": "results" } },
    { guid: "foreign", segments: [{ type: "text", text: "not ours" }] },
    { guid: "r9", segments: rsegs("B-9", "stale"), props: { [RKEY]: "B-9" } },
  ]);
  const above = JSON.stringify(seam.byGuid.get("above"), (k, v) => (k === "record" || typeof v === "function" ? undefined : v));
  const foreign = JSON.stringify(seam.byGuid.get("foreign").segments);
  const res = await store.results.write("note-rec", [entry("Z-9", "T9"), entry("A-1", "T1")]);
  assert.deepEqual(res, { keys: ["Z-9", "A-1"], changed: 3 }); // two creates and the stale B-9 deleted
  assert.equal(JSON.stringify(seam.byGuid.get("above"), (k, v) => (k === "record" || typeof v === "function" ? undefined : v)), above, "the line above the marker is untouched");
  assert.equal(note.__lines.indexOf(seam.byGuid.get("above")), 0);
  assert.equal(seam.byGuid.has("r9"), false, "a stale result line below the marker goes");
  assert.equal(JSON.stringify(seam.byGuid.get("foreign").segments), foreign, "the keyless line stays");
  assert.ok(note.__lines.indexOf(seam.byGuid.get("foreign")) > note.__lines.indexOf(seam.byGuid.get("mk")), "and stays below the marker");
  assert.equal(seam.byGuid.get("foreign").parent_guid, "");
  const below = note.__lines.slice(note.__lines.findIndex((/** @type {any} */ l) => l.guid === "mk") + 1).filter((/** @type {any} */ l) => l.props[RKEY] != null);
  assert.deepEqual(below.map((/** @type {any} */ l) => l.props[RKEY]), ["Z-9", "A-1"], "Z-9 got its own new line below the marker");
});

// ---------------------------------------------------------------------------------------------
// The table writer (thymer-jira-kvl7.25): one native table under the marker, replaced when its signature changes.
// ---------------------------------------------------------------------------------------------

/** The Markdown of a result table of `rows`: a key and a status each. @param {Array<[string, string]>} rows */
const tmd = (rows) => ["| Key | Status |", "| --- | --- |", ...rows.map(([k, s]) => `| [${k}](${rurl(k)}) | ${s} |`)].join("\n");
/** The marker line of a note. @param {any} note */
const markerOf = (note) => note.__lines.find((/** @type {any} */ l) => l.props["jira.marker"] === "results");
/** The tables of a note, each as its guid, its parent and its cell texts. @param {any} note */
const tablesIn = (note) => note.__lines.filter((/** @type {any} */ l) => l.type === "table").map((/** @type {any} */ t) => {
  const cells = note.__lines.filter((/** @type {any} */ l) => l.type === "table-cell" && l.parent_guid === t.guid).map((/** @type {any} */ c) => c.guid);
  const texts = note.__lines.filter((/** @type {any} */ l) => cells.includes(l.parent_guid)).map((/** @type {any} */ l) => l.segments[0].text?.title ?? l.segments[0].text);
  return { guid: t.guid, parent: t.parent_guid, texts };
});
/** Puts a user table of one cell into a note, below `parent` or at the end of the top level. @param {any} seam @param {any} note @param {string} [parent] */
const userTable = (seam, note, parent = "") => importTable("| mine |\n| --- |", (o) => seam.mkLine(note, { ...o, parentGuid: o.parentGuid ?? parent }));

test("the first table write makes the marker and one table under it, below the user's lines (kvl7.25)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  const before = aboveMarker(note);
  assert.deepEqual(await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]])), { keys: ["A-1"], changed: 1 });
  assert.deepEqual(aboveMarker(note), before);
  const tables = tablesIn(note);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].parent, markerOf(note).guid);
  assert.deepEqual(tables[0].texts, ["Key", "Status", "A-1", "To Do"]);
  assert.deepEqual(await store.results.writeTable("no-such-note", ["A-1"], "s1", tmd([])), { gone: true });
});

test("an identical table write makes no SDK write (kvl7.25)", async () => {
  const { store, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  seam.writes.length = 0;
  assert.deepEqual(await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]])), { keys: ["A-1"], changed: 0 });
  assert.deepEqual(seam.writes, []);
});

test("a changed value leaves exactly one table, the new one (kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const old = tablesIn(note)[0].guid;
  seam.writes.length = 0;
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  const tables = tablesIn(note);
  assert.deepEqual(tables.map((/** @type {any} */ t) => t.texts), [["Key", "Status", "A-1", "Done"]]);
  assert.notEqual(tables[0].guid, old);
  const kinds = seam.writes.map((w) => w.split(" ")[0]);
  assert.deepEqual([kinds[0], kinds[1], kinds[2], kinds.at(-2), kinds.at(-1)], ["markdown", "meta", "delete", "delete", "delete"], "insert, tag, deletes");
  assert.equal(note.__lines.filter((/** @type {any} */ l) => /^table/.test(l.type)).length, 1 + 2 + 2 + 4, "no row, column or cell of the old table is left");
});

test("a failed table insert keeps the old table and the next write repairs the note (kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  seam.failInserts = true;
  await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /table was not written/);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)), ["To Do"]);
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-1"], lines: [], signature: "s1" }, "the old table keeps its keys and its signature");
  seam.failInserts = false;
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)), ["Done"]);
});

test("a stop during the deletes of a table write is repaired by the next write, also when the values went back (igx3)", async () => {
  for (const [signature, status] of [["s2", "Done"], ["s1", "To Do"]]) {
    const { store, note, seam } = await resultRig(USER_LINES);
    await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
    const old = seam.byGuid.get(tablesIn(note)[0].guid);
    const remove = old.delete;
    old.delete = async () => { throw new Error("reload"); };
    await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /reload/);
    old.delete = remove;
    assert.equal(tablesIn(note).length, 2);
    await store.results.writeTable("note-rec", ["A-1"], signature, tmd([["A-1", status]]));
    assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)), [status], signature);
  }
});

test("a stop between the table insert and the tag leaves one extra table and loses nothing (igx3)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const { insertFromMarkdown, getLineItems } = note;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insertFromMarkdown(...a); note.getLineItems = async () => { throw new Error("reload"); }; return ok; };
  await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /reload/);
  Object.assign(note, { insertFromMarkdown, getLineItems });
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)).sort(), ["Done", "To Do"]);
  await store.results.writeTable("note-rec", ["A-1"], "s3", tmd([["A-1", "Closed"]]));
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)).sort(), ["Closed", "Done"], "the untagged table counts as the user's");
});

test("a table insert that makes the table and then fails leaves only the old table (igx3)", async () => {
  for (const end of [() => false, () => { throw new Error("lost reply"); }]) {
    const { store, note } = await resultRig(USER_LINES);
    await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
    const old = tablesIn(note);
    const insert = note.insertFromMarkdown;
    note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { await insert(...a); return end(); };
    await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /table was not written|lost reply/);
    assert.deepEqual(tablesIn(note), old);
  }
});

test("a refused or failing tag leaves only the old table (igx3)", async () => {
  for (const tag of [async () => false, async () => { throw new Error("could not be marked"); }]) {
    const { store, note, seam } = await resultRig(USER_LINES);
    await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
    const old = tablesIn(note);
    const insert = note.insertFromMarkdown;
    note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => {
      const ok = await insert(...a);
      for (const t of tablesIn(note)) if (t.guid !== old[0].guid) seam.byGuid.get(t.guid).setMetaProperties = tag;
      return ok;
    };
    await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /could not be marked/);
    assert.deepEqual(tablesIn(note), old);
  }
});

test("two new tables under the marker stop a table write, and nothing is deleted (data-loss guard, igx3)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const insert = note.insertFromMarkdown;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insert(...a); userTable(seam, note, markerOf(note).guid); return ok; };
  await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])), /could not be told apart/);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)).sort(), ["Done", "To Do", "mine"]);
});

test("a user table added under the marker of a table note survives the next table write and a clear (data-loss guard, igx3)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const mine = userTable(seam, note, markerOf(note).guid);
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.texts.at(-1)).sort(), ["Done", "mine"]);
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.guid), [mine.guid]);
});

test("a user table that moves under the marker during the insert is never tagged and never deleted (data-loss guard, igx3)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  const mine = userTable(seam, note);
  const insert = note.insertFromMarkdown;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insert(...a); mine.parent_guid = markerOf(note).guid; return ok; };
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.deepEqual(tableMeta(mine), []);
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.guid), [mine.guid]);
});

test("a plugin table that the user moved out from under the marker survives later writes (data-loss guard, igx3)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const old = tablesIn(note)[0].guid;
  seam.byGuid.get(old).parent_guid = ""; // dragged to the top level below the marker
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => [t.guid, t.texts.at(-1)]), [[old, "To Do"]]);
});

test("a failed insert still lets the next write remove the table (kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  seam.failInserts = true;
  await assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]])));
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note), []);
});

test("a user table below the marker survives table writes and a clear (data-loss guard, kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const mine = userTable(seam, note);
  seam.writes.length = 0;
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.deepEqual(seam.writes, [], "it does not count as the plugin's table");
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => [t.guid, t.texts]), [[mine.guid, ["mine"]]]);
});

test("a user table under the marker of a list note survives list writes, table writes and a clear (data-loss guard, kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1")]);
  const mine = userTable(seam, note, markerOf(note).guid);
  await store.results.write("note-rec", [entry("A-2", "T2")]);
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => t.guid), [mine.guid], "the list writer leaves it");
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  seam.writes.length = 0;
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.deepEqual(seam.writes, [], "it does not count as the plugin's table");
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  assert.equal(tablesIn(note).length, 2);
  await store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => [t.guid, t.texts]), [[mine.guid, ["mine"]]]);
});

test("a table the user moved from under the marker between the two reads is not deleted (data-loss guard, kvl7.25)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  const old = tablesIn(note)[0].guid;
  const insert = note.insertFromMarkdown;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insert(...a); note.__lines.find((/** @type {any} */ l) => l.guid === old).parent_guid = ""; return ok; }; // dragged to the top level below the marker
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  assert.deepEqual(tablesIn(note).find((/** @type {any} */ t) => t.guid === old)?.texts, ["Key", "Status", "A-1", "To Do"]);
});

test("a form switch leaves one form: a table write takes the list, a list write takes the table (kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.deepEqual(resultKeys(note), []);
  assert.equal(tablesIn(note).length, 1);
  await store.results.write("note-rec", [entry("A-2", "T2")]);
  assert.deepEqual(resultKeys(note), ["A-2"]);
  assert.deepEqual(tablesIn(note), []);
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-2"], lines: ["A-2"] }, "the meta went with the table");
  seam.writes.length = 0;
  await store.results.write("note-rec", [entry("A-2", "T2")]);
  assert.deepEqual(seam.writes, [], "a list note pays nothing for it");
});

test("results.read returns the keys of a table note, and its signature only while the one table stands alone (kvl7.25)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  await store.results.writeTable("note-rec", ["A-1", "A-2"], "s1", tmd([["A-1", "x"], ["A-2", "y"]]));
  seam.writes.length = 0;
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-1", "A-2"], lines: [], signature: "s1" });
  assert.deepEqual(seam.writes, []);
  userTable(seam, note, markerOf(note).guid);
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-1", "A-2"], lines: [], signature: "s1" }, "a user table beside it does not count");
  importTable(tmd([]), (o) => seam.mkLine(note, { ...o, parentGuid: o.parentGuid ?? markerOf(note).guid })).props["jira.table"] = "s1";
  assert.deepEqual(await store.results.read("note-rec"), { keys: ["A-1", "A-2"], lines: [] });
});

test("an unchanged round reads the note of an empty table query once (tqkg)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  let reads = 0;
  const get = note.getLineItems;
  note.getLineItems = (/** @type {any[]} */ ...a) => (reads++, get.apply(note, a));
  const config = { site: SITE, template: "%key%", level: "minimal", targets: [{ id: "t1", jql: "project = X", note: "note-rec", level: "minimal", form: "table" }] };
  const session = { issueCache: new Map(), timeZone: "UTC" };
  const res = await refresh(/** @type {any} */ ({ jira: fakeJira(), store, config, session, now: () => 1_000_000 }));
  assert.equal(res.errors, undefined);
  assert.equal(reads, 1);
});

/** A note with two results markers, each with a tagged table of its own key, as two devices leave it that wrote before they saw each other. */
async function twoMarkers() {
  const rig = await resultRig(USER_LINES);
  await rig.store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  rig.seam.mkLine(rig.note, { guid: "mk2", props: { "jira.marker": "results" } });
  const second = importTable(tmd([["B-2", "Done"]]), (o) => rig.seam.mkLine(rig.note, { ...o, parentGuid: o.parentGuid ?? "mk2" }));
  Object.assign(second.props, { "jira.table": "s1", "jira.tablekeys": "B-2" });
  return { ...rig, second };
}
/** The table meta values of a line, without the empty ones. @param {any} line */
const tableMeta = (line) => ["jira.table", "jira.tablekeys"].map((k) => line.props[k]).filter((v) => v != null);

test("two markers that each hold a plugin table come down to one table (nzes)", async () => {
  const { store, note, seam } = await twoMarkers();
  const read = /** @type {any} */ (await store.results.read("note-rec"));
  assert.deepEqual([read.keys, read.signature], [["A-1", "B-2"], undefined], "the keys of both, and no whole table");
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => [t.parent, t.texts]), [[markerOf(note).guid, ["Key", "Status", "A-1", "To Do"]]]);
  assert.deepEqual(tableMeta(seam.byGuid.get("mk2")), [], "the second marker line stays, and holds no table meta");
  seam.writes.length = 0;
  assert.deepEqual(await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]])), { keys: ["A-1"], changed: 0 });
  assert.deepEqual(seam.writes, []);
  const cleared = await twoMarkers();
  await cleared.store.results.write("note-rec", []);
  assert.deepEqual(tablesIn(cleared.note), []);
  assert.deepEqual(cleared.note.__lines.flatMap(tableMeta), []);
});

test("a user table under a second marker survives a table write and a clear, alone and beside a table of the plugin (data-loss guard, nzes)", async () => {
  for (const beside of [false, true]) {
    const { store, note, seam } = await resultRig(USER_LINES);
    await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
    const second = seam.mkLine(note, { props: { "jira.marker": "results" } });
    const mine = userTable(seam, note, second.guid);
    if (beside) Object.assign(userTable(seam, note, second.guid).props, { "jira.table": "s9", "jira.tablekeys": "B-2" });
    await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
    assert.equal(tablesIn(note).length, 2);
    await store.results.write("note-rec", []);
    assert.deepEqual(tablesIn(note).map((/** @type {any} */ t) => [t.guid, t.texts]), [[mine.guid, ["mine"]]]);
  }
});

test("a table the user moved from under a second marker between the two reads is not deleted (data-loss guard, nzes)", async () => {
  const { store, note, second } = await twoMarkers();
  const insert = note.insertFromMarkdown;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insert(...a); second.parent_guid = markerOf(note).guid; return ok; };
  await store.results.writeTable("note-rec", ["A-1"], "s2", tmd([["A-1", "Done"]]));
  assert.deepEqual(tablesIn(note).find((/** @type {any} */ t) => t.guid === second.guid)?.texts, ["Key", "Status", "B-2", "Done"]);
});

/** Holds the first call of `note[method]` that `held` accepts until the test lets it go. @param {any} note @param {string} method @param {(...a: any[]) => boolean} [held] */
function hold(note, method, held = () => true) {
  const real = note[method];
  /** @type {() => void} */ let go = () => {};
  const gate = new Promise((r) => { go = () => r(undefined); });
  /** @type {Promise<void>} */ const reached = new Promise((r) => {
    note[method] = async (/** @type {any[]} */ ...a) => {
      if (held(...a)) { note[method] = real; r(); await gate; }
      return real(...a);
    };
  });
  return { reached, go };
}

test("a clear that starts while a table insert waits leaves no plugin table (4wvc)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  const insert = hold(note, "insertFromMarkdown");
  const table = store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  await insert.reached;
  const clear = store.results.write("note-rec", []);
  await tick();
  insert.go();
  await Promise.all([table, clear]);
  assert.deepEqual(tablesIn(note), []);
});

test("a clear that starts while a list write creates a line leaves no result line, also when the read shows the line late (4wvc)", async () => {
  const { store, note } = await resultRig(USER_LINES);
  const create = hold(note, "createLineItem", (_p, _a, _t, _s, props) => props?.[RKEY] != null);
  const list = store.results.write("note-rec", [entry("A-1", "T1")]);
  await create.reached;
  const clear = store.results.write("note-rec", []);
  await tick();
  let late = 1; // the first read after the create misses the line
  note.getLineItems = async () => note.__lines.filter((/** @type {any} */ l) => l.props[RKEY] == null || late-- <= 0);
  create.go();
  await Promise.all([list, clear]);
  assert.deepEqual(resultKeys(note), []);
});

test("a failed write does not block the next write of the note (4wvc)", async () => {
  const { store, note, seam } = await resultRig(USER_LINES);
  const insert = hold(note, "insertFromMarkdown");
  seam.failInserts = true;
  const failed = assert.rejects(store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]])), /not written/);
  await insert.reached;
  const list = store.results.write("note-rec", [entry("A-2", "T2")]);
  insert.go();
  await failed;
  assert.deepEqual(await list, { keys: ["A-2"], changed: 1 });
  assert.deepEqual(resultKeys(note), ["A-2"]);
});

test("the ticket links in the cells enter no index and refuse Paste (kvl7.25)", async () => {
  const ev = captureEvents();
  const { store, note } = await resultRig([{ guid: "u1", segments: [{ type: "linkobj", text: { link: rurl("BC-1"), title: "mine" } }] }], ev.events);
  await store.results.writeTable("note-rec", ["AB-1"], "s1", tmd([["AB-1", "To Do"]]));
  const link = note.__lines.find((/** @type {any} */ l) => l.segments[0]?.text?.title === "AB-1");
  assert.equal(link.segments[0].type, "linkobj");
  assert.equal(await store.lines.eligibleForPaste(link.guid), false);
  ev.fire("lineitem.undeleted", { collectionGuid: "target-col", recordGuid: "note-rec", lineItemGuid: link.guid, source: { isLocal: true } });
  ev.fire("record.updated", { collectionGuid: "target-col", recordGuid: "note-rec", trashed: false, source: { isLocal: true } }); // a restore indexes the note's links
  await tick();
  assert.deepEqual(store.lines.index().map((e) => e.key), ["BC-1"]);
});

test("the created events of a table write are known for five seconds, and a user's own line never is (kvl7.25)", async () => {
  const now = Date.now;
  let later = 0;
  Date.now = () => now() + later; // before the store opens: its clocks hold this function
  const { store, seam } = await resultRig(USER_LINES).finally(() => { Date.now = now; });
  /** @type {any[]} */ const seen = [];
  seam.created = (ev) => seen.push(ev);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  assert.equal(seen.length, 0, "they arrive after the write resolved");
  await tick();
  assert.equal(seen.length, 1 + 2 + 2 + 4);
  assert.ok(seen.every((ev) => store.lines.isOwnWrite(ev)));
  const cellLine = seen.find((ev) => ev.type === "text");
  assert.ok(seen.every((ev) => store.lines.isSelfWrite(ev.lineItemGuid, [])), "Thymer sends an updated event with segments for each new line too (ltg9)");
  assert.equal(store.lines.isOwnWrite({ ...cellLine, recordGuid: "other-note" }), false, "a cell of another note");
  assert.equal(store.lines.isOwnWrite({ ...cellLine, parentGuid: null }), false, "a top-level line");
  assert.equal(store.lines.isOwnWrite({ ...cellLine, parentGuid: "u1" }), false, "a nested line");
  later = 5_000;
  assert.equal(store.lines.isOwnWrite(cellLine), false, "five seconds later a cell is the user's");
});

test("a slow table insert does not shorten the five seconds of its created events (j28w)", async () => {
  const now = Date.now;
  let later = 0;
  Date.now = () => now() + later;
  const { store, note, seam } = await resultRig(USER_LINES).finally(() => { Date.now = now; });
  const insert = note.insertFromMarkdown;
  note.insertFromMarkdown = async (/** @type {any[]} */ ...a) => { const ok = await insert(...a); later = 6_000; return ok; };
  /** @type {any[]} */ const seen = [];
  seam.created = (ev) => seen.push(ev);
  await store.results.writeTable("note-rec", ["A-1"], "s1", tmd([["A-1", "To Do"]]));
  await tick();
  assert.ok(seen.length > 0 && seen.every((ev) => store.lines.isOwnWrite(ev)));
});

test("the created events of a result write are known once for five seconds, and a user's own line never is (m7p8)", async () => {
  const now = Date.now;
  let later = 0;
  Date.now = () => now() + later;
  const { store, note } = await resultRig(USER_LINES).finally(() => { Date.now = now; });
  /** @type {any[]} */ const seen = [];
  const create = note.createLineItem;
  note.createLineItem = async (/** @type {any[]} */ ...a) => { seen.push({ recordGuid: note.guid, afterGuid: a[1]?.guid ?? null, type: a[2] }); const made = await create(...a); seen.at(-1).lineItemGuid = made.guid; return made; };
  await store.results.write("note-rec", [entry("A-1", "T1"), entry("A-2", "T2")]);
  assert.equal(seen.length, 3, "the marker and two result lines");
  assert.equal(store.lines.isOwnWrite({ ...seen[0], afterGuid: "u1" }), false, "a user line after another line of the note");
  assert.equal(store.lines.isOwnWrite({ ...seen[0], recordGuid: "other-note" }), false, "the same place in another note");
  assert.deepEqual(seen.slice(0, 2).map((ev) => store.lines.isOwnWrite(ev)), [true, true]);
  assert.deepEqual([seen[0].lineItemGuid, seen[1].lineItemGuid, "u1"].map((g) => store.lines.isSelfWrite(g, [])), [true, true, false], "the updated event that Thymer sends after each created one (ltg9)");
  assert.equal(store.lines.isOwnWrite(seen[0]), false, "a second line at that place is the user's");
  later = 5_000;
  assert.equal(store.lines.isOwnWrite(seen[2]), false, "five seconds later the place is the user's");
});

// ---------------------------------------------------------------------------------------------
// A note's read also returns the lines of a record embedded in it (thymer-jira-kvl7.13, probe row
// "kvl7 backreferences of embeds and embedded item shape"). The plugin region acts on own lines only.
// ---------------------------------------------------------------------------------------------

/** The guids of the embedded hidden record's items in the fixture below. */
const FOREIGN = ["hid-rec", "hm", "hb", "hn", "hl"];
/** The two parent shapes of a body line's top level: the record item itself (the probe row), or a parent the read does not hold. */
const BODY_PARENTS = /** @type {const} */ ([["under the document item", "hid-rec"], ["with no parent in the read", ""]]);

const HID = { guid: "hid-rec" };
/** Marks a seeded line as a member of the hidden ticket record. @param {any} l @param {string} [type] */
const foreignLine = (l, type) => ((l.record = HID), type && (l.type = type), l);
/**
 * The embedded ticket record: its document line (under docParent) and its body of marker, text with a nested line, and a linkobj, all foreign.
 * @param {any} seam @param {any} note @param {string} docParent @param {string} bodyParent
 */
function embeddedRecord(seam, note, docParent, bodyParent) {
  foreignLine(seam.mkLine(note, { guid: "hid-rec", parentGuid: docParent }), "document");
  foreignLine(seam.mkLine(note, { guid: "hm", parentGuid: bodyParent, props: { "jira.marker": "description" } }));
  foreignLine(seam.mkLine(note, { guid: "hb", parentGuid: bodyParent, segments: [{ type: "text", text: "body" }] }));
  foreignLine(seam.mkLine(note, { guid: "hn", parentGuid: "hb", segments: [{ type: "text", text: "nested" }] }));
  foreignLine(seam.mkLine(note, { guid: "hl", parentGuid: bodyParent, segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-9", title: "embedded" } }] }));
}

/**
 * A note with a user line, an embed of a hidden ticket record and `tail` lines, as getLineItems(false) returns them:
 * the transclusion line (own), then the record as a "document" item and its body (marker, text, nested line, linkobj).
 * @param {string} bodyParent @param {LineSeed[]} [tail] lines below the embed
 */
async function embedRig(bodyParent, tail = []) {
  const dataCol = dataColSeed();
  const noteCol = targetColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, noteCol]));
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(noteCol);
  const note = noteCol.records[0];
  seam.mkLine(note, { guid: "u1", segments: [{ type: "text", text: "keep" }] });
  seam.mkLine(note, { guid: "t1", props: { itemref: "hid-rec" } }).type = "transclusion";
  embeddedRecord(seam, note, "hid-col", bodyParent);
  for (const o of tail) seam.mkLine(note, o);
  const { events, fire } = captureEvents();
  const store = await openNow(data, /** @type {any} */ (events), { getSite: () => "x.test" });
  seam.writes.length = 0; // the startup self-check's own writes (kvl7.10)
  return { store, note, seam, fire };
}
/** The user's Jira link line below an embed. @type {LineSeed} */
const USER_LINK = { guid: "u2", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: "mine" } }] };

for (const [shape, bodyParent] of BODY_PARENTS) {
  test(`an embedded record's marker and link lines are no region and no user lines, body ${shape} (kvl7.13)`, async () => {
    const { store, fire } = await embedRig(bodyParent, [USER_LINK]);
    assert.deepEqual(await store.results.read("note-rec"), { keys: [], lines: [] }, "no marker is found in the read");
    assert.equal(await store.lines.eligibleForPaste("u2"), true, "the user line below the embed stays a user line");
    fire("record.updated", { collectionGuid: "target-col", recordGuid: "note-rec", trashed: false, source: { isLocal: true } });
    await tick();
    assert.deepEqual((await store.lines.index()).map((e) => `${e.line} ${e.key}`), ["u2 AB-1"], "the own link line is indexed, the embedded linkobj is not");
  });

  test(`a result write beside an embed creates its marker after the own lines and touches no embedded item, body ${shape} (kvl7.13)`, async () => {
    const { store, note, seam } = await embedRig(bodyParent);
    const before = JSON.stringify(FOREIGN.map((g) => [g, seam.byGuid.get(g).segments, seam.byGuid.get(g).props, seam.byGuid.get(g).parent_guid]));
    await store.results.write("note-rec", [entry("A-1", "T1")]);
    const order = note.__lines.map((/** @type {any} */ l) => l.guid);
    assert.equal(order[order.indexOf("t1") + 1], note.__lines.find((/** @type {any} */ l) => l.props["jira.marker"] === "results").guid, "the marker follows the own transclusion line, not the embedded record");
    assert.ok(seam.writes.every((w) => w.startsWith("create ")), `only creates: ${seam.writes}`);
    await store.results.write("note-rec", []);
    assert.equal(seam.writes.filter((w) => FOREIGN.some((g) => w === `delete ${g}` || w === `segments ${g}` || w === `move ${g}`)).length, 0, "no embedded item is written");
    assert.equal(JSON.stringify(FOREIGN.map((g) => [g, seam.byGuid.get(g)?.segments, seam.byGuid.get(g)?.props, seam.byGuid.get(g)?.parent_guid])), before, "every embedded item is unchanged");
  });
}

// Positive control for the two tests above: they only guard anything while the embedded marker line is a live
// marker. Reached as an own line it must make the user line below it plugin text; if the fixture loses the
// marker prop, this fails instead of the embed tests going quietly blind.
test("the embedded marker would be a region start if the read counted it as an own line (control)", async () => {
  const { store, seam } = await embedRig("", [USER_LINK]);
  assert.equal(await store.lines.eligibleForPaste("u2"), true, "foreign, the marker is ignored");
  seam.byGuid.get("hm").record = { guid: "note-rec" };
  assert.equal(await store.lines.eligibleForPaste("u2"), false, "own, the marker opens a region that holds u2");
});

test("embedded items nested under a result line's transclusion line survive the delete of that line (kvl7.13)", async () => {
  const { store, note, seam } = await embedRig("hid-rec");
  await store.results.write("note-rec", [entry("A-1", "T1")]);
  const a1 = resultLine(note, "A-1");
  // The embed sits below the result line: the transclusion line is its child and the embedded items hang under that line.
  seam.byGuid.get("t1").parent_guid = a1.guid;
  seam.byGuid.get("hid-rec").parent_guid = "t1";
  seam.writes.length = 0;
  await store.results.write("note-rec", []);
  assert.equal(seam.byGuid.has(a1.guid), false, "the result line goes");
  assert.equal(seam.byGuid.has("t1"), false, "its own transclusion child goes with it");
  for (const g of FOREIGN) assert.equal(seam.byGuid.has(g), true, `${g} of the embedded record stays`);
});

test("an item with no record guid under a transclusion line is foreign, one with no record guid elsewhere stays own (kvl7.13 F2)", async () => {
  const { store, note, seam } = await embedRig("hid-rec", [USER_LINK]);
  const ghost = seam.mkLine(note, { guid: "ghost", parentGuid: "t1", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-8", title: "g" } }], after: "t1" });
  ghost.record = undefined;
  await store.results.write("note-rec", [entry("A-1", "T1")]);
  const a1 = resultLine(note, "A-1");
  const kid = seam.mkLine(note, { guid: "kid", parentGuid: a1.guid, after: a1.guid, segments: [{ type: "text", text: "no record guid" }] });
  kid.record = undefined; // a nested line may carry none (store.js nested lines)
  seam.byGuid.get("t1").parent_guid = a1.guid; // the transclusion line now hangs under the doomed result line, ghost under it
  const ghostBefore = JSON.stringify(ghost.segments);
  await store.results.write("note-rec", []);
  assert.equal(seam.byGuid.has("kid"), false, "a nested own line with no record guid is still deleted with its parent");
  assert.equal(seam.byGuid.has("ghost"), true, "the item under the transclusion line is never written");
  assert.equal(JSON.stringify(seam.byGuid.get("ghost").segments), ghostBefore);
});

// ---------------------------------------------------------------------------------------------
// The live ticket record under each result line, behind a startup self-check (thymer-jira-kvl7.10).
// ---------------------------------------------------------------------------------------------

/** A note, the hidden state record and three ticket records (tk-1..tk-3 for A-1..A-3); `hook` runs before openStore. @param {{ note?: LineSeed[], state?: LineSeed[], hook?: (c: any) => void }} [o] */
async function embedWriteRig(o = {}) {
  const dataCol = dataColSeed();
  const tcol = ticketsColSeed(["A-1", "A-2", "A-3"].map((k, i) => ticketRec(`tk-${i + 1}`, k)));
  const noteCol = targetColSeed();
  const data = /** @type {any} */ (fakeData([dataCol, tcol, noteCol]));
  const seam = withLines(data);
  for (const c of [dataCol, tcol, noteCol]) seam.wireCol(c);
  const note = noteCol.records[0], state = dataCol.records[0];
  for (const l of o.note ?? []) seam.mkLine(note, l);
  for (const l of o.state ?? []) seam.mkLine(state, l);
  o.hook?.({ data, seam, note, state });
  /** @type {any[]} */ const errors = [];
  const store = await openNow(data, /** @type {any} */ ({ on: () => {} }), { getSite: () => SITE, onError: (e) => errors.push(e) });
  seam.writes.length = 0;
  return { store, note, state, seam, data, errors };
}
/** A result entry carrying its ticket record guid. @param {string} k @param {string} guid */
const withRec = (k, guid) => ({ ...entry(k, "T"), recordGuid: guid });
/** The children of a line, display order. @param {any} note @param {any} parent */
const kids = (note, parent) => note.__lines.filter((/** @type {any} */ l) => l.parent_guid === parent.guid);
/** A note already holding the results marker, the A-1 line and an embed child of `itemref`. @param {string} itemref @returns {LineSeed[]} */
const embedNote = (itemref) => [
  { guid: "mk", props: { "jira.marker": "results" } },
  { guid: "r1", segments: rsegs("A-1", "T"), props: { [RKEY]: "A-1" } },
  { guid: "e1", parentGuid: "r1", type: "transclusion", props: { itemref } },
];
/** The state record's lines a self-check must never touch. @type {LineSeed[]} */
const STATE_SEED = [{ guid: "st", props: { "jira.state": "1" } }, { guid: "ul", segments: [{ type: "text", text: "mine" }] }, { guid: "tl", type: "transclusion", props: { itemref: "elsewhere" } }];
/** A hook that makes the fresh read-back of a check line answer null `n` times. @param {number} n */
const nullReadBack = (n) => (/** @type {any} */ { data }) => {
  const orig = data.getLineItem;
  let left = n;
  data.getLineItem = async (/** @type {string} */ g) => { const l = await orig(g); if (l && l.type === "transclusion" && g !== "tl" && left > 0) { left--; return null; } return l; };
};
/** Hooks that make the state record's transclusion create fail in one of three ways. */
const BROKEN_EMBEDS = /** @type {const} */ ([
  ["drops props.itemref", (/** @type {any} */ { state }) => { const c = state.createLineItem; state.createLineItem = (/** @type {any[]} */ ...a) => c(a[0], a[1], a[2], a[3], a[2] === "transclusion" ? {} : a[4]); }],
  ["returns null", (/** @type {any} */ { state }) => { const c = state.createLineItem; state.createLineItem = (/** @type {any[]} */ ...a) => (a[2] === "transclusion" ? null : c(...a)); }],
  ["throws", (/** @type {any} */ { state }) => { const c = state.createLineItem; state.createLineItem = (/** @type {any[]} */ ...a) => { if (a[2] === "transclusion") throw new Error("boom"); return c(...a); }; }],
]);

test("the startup self-check passes: embeds are on and the state record keeps no check line (kvl7.10)", async () => {
  const { store, state, errors } = await embedWriteRig();
  assert.equal(store.embeds.ok(), true);
  assert.deepEqual(errors, []);
  assert.deepEqual(state.__lines.filter((/** @type {any} */ l) => l.type === "transclusion"), []);
  assert.equal(state.__lines.length, 1, "only the state line");
});

test("the self-check deletes only its own check line (kvl7.10 F5)", async () => {
  const { store, state, seam } = await embedWriteRig({ state: STATE_SEED });
  assert.equal(store.embeds.ok(), true);
  assert.deepEqual(state.__lines.map((/** @type {any} */ l) => l.guid), ["st", "ul", "tl"], "a user line and another transclusion line survive");
  assert.equal(seam.byGuid.get("tl").props.itemref, "elsewhere");
});

test("a first null read-back followed by a good one passes; two null read-backs fail (kvl7.10)", async () => {
  const once = await embedWriteRig({ state: STATE_SEED, hook: nullReadBack(1) });
  assert.equal(once.store.embeds.ok(), true);
  assert.deepEqual(once.errors, []);
  const twice = await embedWriteRig({ state: STATE_SEED, hook: nullReadBack(2) });
  assert.equal(twice.store.embeds.ok(), false);
  assert.equal(twice.errors.length, 1);
  assert.deepEqual(twice.state.__lines.filter((/** @type {any} */ l) => ["st", "ul", "tl"].includes(l.guid)).map((/** @type {any} */ l) => l.guid), ["st", "ul", "tl"], "the user lines survive a failed check");
});

for (const [what, hook] of BROKEN_EMBEDS) {
  test(`a self-check whose create ${what} turns embeds off: one report, links only, an existing embed stays (kvl7.10)`, async () => {
    const { store, note, seam, errors } = await embedWriteRig({ note: embedNote("tk-2"), hook });
    assert.equal(store.embeds.ok(), false);
    assert.equal(errors.length, 1);
    assert.match(String(/** @type {any} */ (errors[0]).message), /embeds are off on this device/);
    const res = await store.results.write("note-rec", [withRec("A-1", "tk-1"), withRec("A-2", "tk-2")]);
    assert.deepEqual(res, { keys: ["A-1", "A-2"], changed: 1 });
    assert.equal(seam.writes.length, 1, `only the A-2 link line: ${seam.writes}`);
    assert.deepEqual(note.__lines.filter((/** @type {any} */ l) => l.type === "transclusion").map((/** @type {any} */ l) => l.guid), ["e1"], "no embed written, the existing one stays");
    assert.equal(await store.embeds.ensure("r1", "tk-1", "note-rec"), false, "ensure is a no-op returning false");
    assert.equal(seam.byGuid.has("e1"), true);
    assert.equal(errors.length, 1, "reported once");
  });
}

test("a result line gains one first child transclusion of its ticket record; a second identical write makes no SDK write (kvl7.10)", async () => {
  const { store, note, seam } = await embedWriteRig();
  const both = [withRec("A-1", "tk-1"), withRec("A-2", "tk-2")];
  assert.deepEqual(await store.results.write("note-rec", both), { keys: ["A-1", "A-2"], changed: 2 });
  for (const [k, g] of [["A-1", "tk-1"], ["A-2", "tk-2"]]) {
    assert.deepEqual(kids(note, resultLine(note, k)).map((/** @type {any} */ l) => [l.type, l.props.itemref]), [["transclusion", g]], k);
  }
  assert.deepEqual(resultKeys(note), ["A-1", "A-2"], "the embed children are no result lines");
  seam.writes.length = 0;
  assert.deepEqual(await store.results.write("note-rec", both), { keys: ["A-1", "A-2"], changed: 0 });
  assert.deepEqual(seam.writes, []);
});

test("a result line that data.getLineItem cannot read back yet still gets its embed in the same write (kvl7.27)", async () => {
  /** Guids of the lines made after the hook ran: the SDK does not resolve them at once. @type {Set<string>} */ const hidden = new Set();
  const { store, note } = await embedWriteRig({ hook: (/** @type {any} */ { data, note: n }) => {
    const create = n.createLineItem, read = data.getLineItem;
    n.createLineItem = async (/** @type {any[]} */ ...a) => { const l = await create(...a); if (l) hidden.add(l.guid); return l; };
    data.getLineItem = async (/** @type {string} */ g) => (hidden.has(g) ? null : read(g));
  } });
  assert.deepEqual(await store.results.write("note-rec", [withRec("A-1", "tk-1")]), { keys: ["A-1"], changed: 1 });
  assert.deepEqual(kids(note, resultLine(note, "A-1")).map((/** @type {any} */ l) => [l.type, l.props.itemref]), [["transclusion", "tk-1"]]);
});

test("a child embedding another ticket record is replaced, created before the old one goes (kvl7.10)", async () => {
  const { store, note, seam } = await embedWriteRig({ note: embedNote("tk-2") });
  await store.results.write("note-rec", [withRec("A-1", "tk-1")]);
  assert.equal(seam.byGuid.has("e1"), false);
  assert.deepEqual(kids(note, seam.byGuid.get("r1")).map((/** @type {any} */ l) => l.props.itemref), ["tk-1"]);
  assert.deepEqual(seam.writes.map((w) => w.split(" ")[0]), ["create", "delete"]);
});

test("a duplicate embed goes; a child transclusion of a non-ticket record and a child line of another type stay (kvl7.10 F1)", async () => {
  const { store, note, seam } = await embedWriteRig({ note: embedNote("tk-1") });
  const a1 = seam.byGuid.get("r1");
  seam.mkLine(note, { guid: "dup", parentGuid: "r1", type: "transclusion", props: { itemref: "tk-1" } });
  seam.mkLine(note, { guid: "nt", parentGuid: "r1", type: "transclusion", props: { itemref: "page-9" } });
  seam.mkLine(note, { guid: "uc", parentGuid: "r1", segments: [{ type: "text", text: "mine" }] });
  seam.writes.length = 0;
  await store.results.write("note-rec", [withRec("A-1", "tk-1")]);
  assert.deepEqual(kids(note, a1).map((/** @type {any} */ l) => l.guid), ["e1", "nt", "uc"], "the first embed is kept, the duplicate goes, user children stay");
  assert.deepEqual(seam.writes, ["delete dup"]);
});

test("ensure with a null record guid deletes the ticket-card children and keeps every other child, and creates nothing", async () => {
  const { store, note, seam } = await embedWriteRig({ note: embedNote("tk-1") });
  seam.mkLine(note, { guid: "nt", parentGuid: "r1", type: "transclusion", props: { itemref: "page-9" } });
  seam.mkLine(note, { guid: "uc", parentGuid: "r1", segments: [{ type: "text", text: "mine" }] });
  seam.writes.length = 0;
  assert.equal(await store.embeds.ensure("r1", null, "note-rec"), true);
  assert.deepEqual(kids(note, seam.byGuid.get("r1")).map((/** @type {any} */ l) => l.guid), ["nt", "uc"], "the non-ticket transclusion and the user line stay");
  assert.deepEqual(seam.writes, ["delete e1"]);
  seam.writes.length = 0;
  assert.equal(await store.embeds.ensure("r1", null, "note-rec"), true, "a line with no card: nothing to do");
  assert.deepEqual(seam.writes, [], "no broken itemref:null card is created");
});

test("a null record guid in a results write removes the card of a kept line; a line with no card costs no extra read; undefined leaves the card", async () => {
  const { store, note, seam } = await embedWriteRig({ note: embedNote("tk-1") });
  await store.results.write("note-rec", [entry("A-1", "T")]); // undefined: the card stays
  assert.equal(seam.byGuid.has("e1"), true);
  seam.writes.length = 0;
  assert.deepEqual(await store.results.write("note-rec", [{ ...entry("A-1", "T"), recordGuid: null }]), { keys: ["A-1"], changed: 0 });
  assert.equal(seam.byGuid.has("e1"), false, "the card goes");
  assert.deepEqual(seam.writes, ["delete e1"]);
  let reads = 0;
  const get = note.getLineItems;
  note.getLineItems = (/** @type {any[]} */ ...a) => (reads++, get.apply(note, a));
  await store.results.write("note-rec", [entry("A-1", "T")]);
  const base = reads;
  reads = 0;
  seam.writes.length = 0;
  await store.results.write("note-rec", [{ ...entry("A-1", "T"), recordGuid: null }, { ...entry("A-2", "T"), recordGuid: null }]);
  assert.equal(reads, base + 1, "no card under a kept line, a new line has none: only the read that finds the new line (4wvc)");
  assert.deepEqual(note.__lines.filter((/** @type {any} */ l) => l.type === "transclusion"), [], "a new line gets no card");
});

for (const n of [2, 3]) {
  test(`a result write with ${n} cards reads the note at most 3 times the first time and once unchanged (9woz)`, async () => {
    const { store, note } = await embedWriteRig();
    const entries = [1, 2, 3].slice(0, n).map((i) => withRec(`A-${i}`, `tk-${i}`));
    let reads = 0;
    const get = note.getLineItems;
    note.getLineItems = (/** @type {any[]} */ ...a) => (reads++, get.apply(note, a));
    await store.results.write("note-rec", entries);
    assert.ok(reads <= 3, `first write: ${reads} reads`);
    assert.equal(note.__lines.filter((/** @type {any} */ l) => l.type === "transclusion").length, n);
    reads = 0;
    await store.results.write("note-rec", entries);
    assert.equal(reads, 1, "unchanged write");
  });
}

test("a card the user moves after the write has read the note is not deleted (9woz)", async () => {
  const { store, note, seam } = await embedWriteRig({ note: [...embedNote("tk-2"), { guid: "u", segments: [{ type: "text", text: "mine" }] }] });
  const get = note.getLineItems;
  let n = 0;
  note.getLineItems = async () => { const all = (await get()).map((/** @type {any} */ l) => Object.assign(Object.create(l), { parent_guid: l.parent_guid })); if (n++ === 0) seam.byGuid.get("e1").parent_guid = "u"; return all; };
  await store.results.write("note-rec", [withRec("A-1", "tk-1")]);
  assert.equal(seam.byGuid.has("e1"), true);
});

test("an entry without a record guid writes no embed and deletes none (kvl7.10)", async () => {
  const { store, seam } = await embedWriteRig({ note: embedNote("tk-2") });
  await store.results.write("note-rec", [entry("A-1", "T")]);
  assert.deepEqual(seam.writes, []);
  assert.equal(seam.byGuid.has("e1"), true);
});

for (const [shape, bodyParent] of BODY_PARENTS) {
  for (const docParent of ["hid-col", "e1"]) {
    test(`replacing a child that embeds another ticket record deletes only that transclusion line, body ${shape}, document under ${docParent} (kvl7.10)`, async () => {
      const { store, note, seam } = await embedWriteRig({ note: embedNote("tk-2") });
      embeddedRecord(seam, note, docParent, bodyParent);
      foreignLine(seam.mkLine(note, { guid: "hx", parentGuid: "r1", props: { itemref: "tk-2" } }), "transclusion"); // an embedded item the read hangs on the result line itself: not an own line
      seam.writes.length = 0;
      await store.results.write("note-rec", [withRec("A-1", "tk-1")]);
      assert.equal(seam.byGuid.has("e1"), false, "the transclusion line goes");
      assert.deepEqual(seam.writes.filter((w) => w.startsWith("delete ")), ["delete e1"], "and it is the only delete");
      for (const g of ["hid-rec", "hm", "hb", "hn", "hl", "hx"]) assert.equal(seam.byGuid.has(g), true, `${g} of the embedded record survives`);
      assert.deepEqual(kids(note, seam.byGuid.get("r1")).filter((/** @type {any} */ l) => l.guid !== "hx").map((/** @type {any} */ l) => l.props.itemref), ["tk-1"], "the new embed is the child");
    });
  }
}

// ---------------------------------------------------------------------------------------------
// The daily orphan pass (thymer-jira-kvl7.9): two-pass grace, cap, veto and the closed gates.
// ---------------------------------------------------------------------------------------------

/** Seeded ticket records of SITE for `keys`, guid `r-<key>`. @param {string[]} keys */
const recsOf = (keys) => keys.map((k) => ticketRec(`r-${k}`, k));

/**
 * A store over ticket `records`; each can trash itself (it fires the event the SDK sends) and answers
 * getBackReferences from `refs` (an Error in the map makes it throw). `pass` runs one orphan pass with
 * no protection but the index.
 * @param {any[]} records @param {{ links?: any[], noEvent?: boolean, throwOnTrash?: boolean, onError?: (e: unknown) => void }} [o]
 */
async function orphanRig(records, o = {}) {
  const t = await ticketStore({ records, links: o.links, onError: o.onError });
  /** @type {Map<string, any>} */ const refs = new Map();
  /** @type {string[]} */ const trashed = [];
  for (const r of t.tcol.records) {
    r.getBackReferences = async () => { const v = refs.get(r.guid) ?? []; if (v instanceof Error) throw v; return v; };
    r.trash = () => {
      trashed.push(r.guid);
      if (o.throwOnTrash) throw new Error("trash refused");
      if (!o.noEvent) t.fire("record.updated", trashEvent(r.guid));
    };
  }
  const pass = (/** @type {Record<string, any>} */ over = {}) => t.store.tickets.trashOrphans({ regionKeys: new Set(), skip: new Set(), ownsRound: async () => true, max: 10, ...over });
  return { ...t, refs, trashed, pass };
}
const lineRef = { record: { guid: "user-note" }, kind: "line", lineItemGuid: "embed-line" };

test("a key no source names is trashed on the second consecutive pass, not the first (kvl7.9)", async () => {
  const { pass, trashed, store } = await orphanRig(recsOf(["A-1"]));
  await pass();
  assert.deepEqual(trashed, [], "the first sighting trashes nothing");
  await pass();
  assert.deepEqual(trashed, ["r-A-1"]);
  assert.equal(store.tickets.guidOf("A-1"), null, "the trash event took the id out of the map");
});

test("a key that is no orphan in one pass starts its grace again (kvl7.9)", async () => {
  const { pass, trashed } = await orphanRig(recsOf(["A-1"]));
  await pass();
  await pass({ regionKeys: new Set(["A-1"]) });
  await pass();
  assert.deepEqual(trashed, [], "the pass between broke the run of two");
  await pass();
  assert.deepEqual(trashed, ["r-A-1"]);
});

test("an index entry (off ones, any site), a region key and a round upsert each protect a record (kvl7.9)", async () => {
  const records = [...recsOf(["AB-1", "BB-2", "CB-3", "DB-4", "EB-5"]), ticketRec("r-GB-7", "GB-7", { "Jira id": "other.test/GB-7" })];
  const { pass, trashed, store } = await orphanRig(records, { links: [
    { line: "L1", page: "p", key: "AB-1", title: "t" },
    { line: "L2", page: "p", key: "BB-2", title: "t", off: true },
    { line: "L3", page: "p", key: "GB-7", title: "t" },
  ] });
  assert.deepEqual([...store.lines.namedKeys()].sort(), ["AB-1", "BB-2", "GB-7"], "namedKeys lists off entries too");
  assert.deepEqual(store.lines.index().map((e) => e.key).sort(), ["AB-1", "GB-7"], "index() drops the off entry, so it must not feed the pass");
  const keep = { regionKeys: new Set(["CB-3"]), skip: new Set(["DB-4"]) };
  await pass(keep);
  await pass(keep);
  assert.deepEqual(trashed, ["r-EB-5"], "only the record nothing names goes");
});

test("with 25 orphans the passes trash the cap, the cap and the rest (kvl7.9)", async () => {
  const { pass, trashed } = await orphanRig(recsOf(Array.from({ length: 25 }, (_, i) => `K-${i}`)));
  /** @type {number[]} */ const counts = [];
  for (let i = 0; i < 4; i++) { await pass({ max: 10 }); counts.push(trashed.length); }
  assert.deepEqual(counts, [0, 10, 20, 25], "first sighting, then 10, 10 and 5");
});

for (const [name, hang] of /** @type {Array<[string, (t: any, wait: Promise<void>) => void]>} */ ([
  ["a reload in flight", (t, wait) => { const real = t.data.getAllCollections; t.data.getAllCollections = async () => { await wait; return real(); }; }],
  ["an index rebuild in flight", (t, wait) => { const links = t.dataCol.records[1]; const real = links.getLineItems; links.getLineItems = async (/** @type {any} */ ...a) => { await wait; return real(...a); }; }],
])) {
  test(`${name} trashes nothing and is no sighting (kvl7.9)`, async () => {
    const rig = await orphanRig(recsOf(["A-1"]));
    await rig.pass(); // a sighting while the store was settled
    /** @type {() => void} */ let release = () => {};
    hang(rig, new Promise((r) => { release = () => r(undefined); }));
    rig.fire("reload", {});
    await tick();
    assert.equal(rig.store.lines.settled(), false);
    await rig.pass();
    assert.deepEqual(rig.trashed, []);
    release();
    await tick();
    assert.equal(rig.store.lines.settled(), true);
    await rig.pass();
    assert.deepEqual(rig.trashed, ["r-A-1"], "the sighting before the reload still counts");
  });
}

test("a round lock lost at the start or between two trashes stops the pass (F2, kvl7.9)", async () => {
  const { pass, trashed } = await orphanRig(recsOf(["A-1", "B-2", "C-3"]));
  await pass();
  await pass({ ownsRound: async () => false });
  assert.deepEqual(trashed, [], "lost before the first trash");
  let asked = 0;
  await pass({ ownsRound: async () => ++asked <= 2 }); // the start and the first trash
  assert.deepEqual(trashed, ["r-A-1"], "lost before the second trash");
});

test("a back reference of kind line vetoes a trash; a property reference does not; a throw vetoes (kvl7.9)", async () => {
  const { pass, trashed, refs } = await orphanRig(recsOf(["A-1", "B-2", "C-3", "D-4"]));
  refs.set("r-A-1", [lineRef]);
  refs.set("r-B-2", [{ record: { guid: "user-note" }, kind: "property", propertyId: "p" }]);
  refs.set("r-C-3", new Error("sdk down"));
  await pass();
  await pass();
  assert.deepEqual([...trashed].sort(), ["r-B-2", "r-D-4"]);
});

test("an embed in a user note protects its record on every pass until the note is gone (kvl7.9)", async () => {
  const { pass, trashed, refs } = await orphanRig(recsOf(["A-1", "B-2"]));
  refs.set("r-A-1", [lineRef]); // an embed of the record: a transclusion line in a user note
  refs.set("r-B-2", [{ record: { guid: "user-note" }, kind: "line", lineItemGuid: "single-line-embed" }]); // a single-line embed of one of its lines
  for (let i = 0; i < 3; i++) await pass();
  assert.deepEqual(trashed, []);
  refs.clear(); // the note that held both embeds is trashed: the SDK lists no entry
  await pass();
  assert.deepEqual([...trashed].sort(), ["r-A-1", "r-B-2"]);
});

test("an embed removed after the first sighting leaves the record trashed on the second pass (kvl7.9)", async () => {
  const { pass, trashed, refs } = await orphanRig(recsOf(["A-1"]));
  refs.set("r-A-1", [lineRef]);
  await pass();
  refs.clear();
  await pass();
  assert.deepEqual(trashed, ["r-A-1"]);
});

test("a trash with no event stays a candidate and the next pass retries it (kvl7.9)", async () => {
  const { pass, trashed, store } = await orphanRig(recsOf(["A-1"]), { noEvent: true });
  await pass();
  await pass();
  assert.deepEqual(trashed, ["r-A-1"]);
  assert.equal(store.tickets.guidOf("A-1"), "r-A-1", "no event, so the id stays");
  await pass();
  assert.deepEqual(trashed, ["r-A-1", "r-A-1"]);
});

test("a throwing trash is reported and ends the batch (kvl7.9)", async () => {
  /** @type {unknown[]} */ const reported = [];
  const { pass, trashed } = await orphanRig(recsOf(["A-1", "B-2", "C-3"]), { throwOnTrash: true, onError: (e) => reported.push(e) });
  await pass();
  await pass();
  assert.equal(trashed.length, 1, "no second trash after the throw");
  assert.equal(reported.length, 1);
  assert.match(String(/** @type {any} */ (reported[0]).message), /trash refused/);
});

test("an untrash event puts the trashed id back in the map (kvl7.9)", async () => {
  const { pass, store, fire } = await orphanRig(recsOf(["A-1"]));
  await pass();
  await pass();
  assert.equal(store.tickets.guidOf("A-1"), null);
  fire("record.updated", { ...trashEvent("r-A-1"), trashed: false });
  await tick();
  assert.equal(store.tickets.guidOf("A-1"), "r-A-1");
});

// ---------------------------------------------------------------------------------------------
// kvl7.21: a link line's pinned level rides in its link-index entry.
// ---------------------------------------------------------------------------------------------

/** One user line and its seeded index line `idx-1` (a title the user edited when `shown` differs from the index title). @param {Record<string, any>} [meta] extra jira.link fields @param {string} [shown] */
async function pinRig(meta = {}, shown = "Old T") {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.mkLine(targetCol.records[0], { guid: "user-line", segments: [{ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title: shown } }] });
  const linksRec = dataCol.records.find((/** @type {any} */ r) => r.name === "links");
  seam.mkLine(linksRec, { guid: "idx-1", segments: [], props: { "jira.link": JSON.stringify({ line: "user-line", page: "note-rec", key: "AB-1", title: "Old T", ...meta }) } });
  const { events, fire } = captureEvents();
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ (events), { getSite: () => "x.test" });
  const metaOf = () => JSON.parse(seam.byGuid.get("idx-1").props["jira.link"]);
  return { store, seam, fire, metaOf };
}

test("add writes the level into the meta, a later add without one keeps it, and entryFrom ignores a bogus level (kvl7.21)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.mkLine(targetCol.records[0], { guid: "user-line", segments: [] });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "x.test" });
  /** @param {string} line */
  const meta = (line) => JSON.parse([...seam.byGuid.values()].find((l) => l.props?.["jira.link"] && JSON.parse(l.props["jira.link"]).line === line).props["jira.link"]);
  assert.equal(await store.lines.add("user-line", "AB-1", "T", "complete"), true);
  assert.equal(meta("user-line").level, "complete", "the pin is in the meta");
  assert.equal(await store.lines.add("user-line", "AB-1", "T2"), true);
  assert.equal(meta("user-line").title, "T2");
  assert.equal(meta("user-line").level, "complete", "a re-add without a level keeps the pin");
  assert.deepEqual([...store.lines.pins()], [["AB-1", ["complete"]]]);

  const bogus = await pinRig({ level: "bogus" });
  assert.deepEqual(bogus.store.lines.index().map((e) => e.key), ["AB-1"], "the entry loads");
  assert.deepEqual([...bogus.store.lines.pins()], [], "a level outside LEVELS is no pin");
});

test("a retitled link goes off with its level, which the pins read, a reload and a synced event keep (F21-1, kvl7.21)", async () => {
  const { store, fire, metaOf } = await pinRig({ level: "complete" }, "User T");
  assert.equal(await store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "detached");
  assert.deepEqual({ off: metaOf().off, level: metaOf().level }, { off: true, level: "complete" }, "the off write rewrote the meta with the level");
  assert.deepEqual(store.lines.index(), [], "an off entry never surfaces");
  assert.deepEqual([...store.lines.pins()], [["AB-1", ["complete"]]], "but the pins read counts it");

  fire("reload", {});
  await tick();
  assert.deepEqual([...store.lines.pins()], [["AB-1", ["complete"]]], "a reload rebuilds the pin from the meta");

  const other = await pinRig({ level: "extended" });
  other.fire("lineitem.updated", { collectionGuid: "data-col", lineItemGuid: "idx-1", source: { isLocal: false }, metaProperties: { "jira.link": JSON.stringify({ line: "user-line", page: "note-rec", key: "AB-1", title: "Old T", off: true, level: "complete" }) } });
  await tick();
  assert.deepEqual([...other.store.lines.pins()], [["AB-1", ["complete"]]], "another device's off meta keeps the level in memory");
  assert.deepEqual(other.store.lines.index(), []);
});

test("an off entry whose line is deleted stays off but loses its pin (parent ruling, kvl7.21)", async () => {
  const { store, fire, metaOf } = await pinRig({ level: "complete", off: true }, "User T");
  assert.deepEqual([...store.lines.pins()], [["AB-1", ["complete"]]], "the pin counts while the line exists");
  fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.equal(metaOf().off, true, "the entry stays off");
  assert.equal(metaOf().level, undefined, "the level is gone on disk");
  assert.deepEqual([...store.lines.pins()], [], "and level(key) no longer counts it");
});

// ---------------------------------------------------------------------------------------------
// kvl7.29: a pin counts only on the site its link line points at.
// ---------------------------------------------------------------------------------------------

/** A local edit of `user-line` that leaves one linkobj to `link`. @param {(name: string, ev: any) => void} fire @param {string} link */
const editLinkTo = (fire, link) => {
  const edited = [{ type: "linkobj", text: { link, title: "Old T" } }];
  fire("lineitem.updated", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true }, getSegments: () => edited, hasSegments: () => true });
};

test("pins() skips an entry whose meta site is not the configured one; no site or the same site counts (kvl7.29 a)", async () => {
  const other = await pinRig({ level: "complete", site: "other.example" });
  assert.deepEqual([...other.store.lines.pins()], [], "another site's pin is not counted");
  const same = await pinRig({ level: "complete", site: "x.test" });
  assert.deepEqual([...same.store.lines.pins()], [["AB-1", ["complete"]]], "the configured site's pin counts");
  const legacy = await pinRig({ level: "complete" });
  assert.deepEqual([...legacy.store.lines.pins()], [["AB-1", ["complete"]]], "a legacy entry without a site counts");
});

test("a link edited to another host keeps the entry but moves its pin off the site, and an edit back restores it (kvl7.29 b)", async () => {
  const { store, fire, metaOf } = await pinRig({ level: "complete" });
  editLinkTo(fire, "https://other.example/browse/AB-1");
  await tick();
  assert.deepEqual(store.lines.index().map((e) => e.key), ["AB-1"], "the entry stays");
  assert.deepEqual([...store.lines.pins()], [], "its pin leaves the configured site");
  assert.equal(metaOf().site, "other.example", "the site is in the meta");
  editLinkTo(fire, "https://x.test/browse/AB-1");
  await tick();
  assert.deepEqual([...store.lines.pins()], [["AB-1", ["complete"]]], "an edit back restores the pin");
  assert.equal(metaOf().site, "x.test");
});

test("an entry without a pin takes the new host after an edit of its link (gy9t)", async () => {
  const { store, fire, metaOf } = await pinRig({ site: "other.example" });
  editLinkTo(fire, "https://x.test/browse/AB-1");
  await tick();
  assert.equal(metaOf().site, "x.test");
  assert.equal(store.lines.index()[0].site, "x.test");
});

test("add stamps a new entry with the configured site, in the meta and in memory (kvl7.29 c)", async () => {
  const dataCol = dataColSeed();
  const targetCol = targetColSeed();
  const data = fakeData([dataCol, targetCol]);
  const seam = withLines(data);
  seam.wireCol(dataCol);
  seam.wireCol(targetCol);
  seam.mkLine(targetCol.records[0], { guid: "user-line", segments: [] });
  const store = await openNow(/** @type {any} */ (data), /** @type {any} */ ({ on: () => {} }), { getSite: () => "https://X.test/" });
  assert.equal(await store.lines.add("user-line", "AB-1", "T", "complete"), true);
  const meta = JSON.parse([...seam.byGuid.values()].find((l) => l.props?.["jira.link"])?.props["jira.link"]);
  assert.equal(meta.site, "x.test", "the meta carries the normalized site");
  assert.equal(store.lines.index()[0].site, "x.test", "so does the entry in memory");
});

test("add never stamps a legacy entry with a site (kvl7.29 d)", async () => {
  const { store, metaOf } = await pinRig({ level: "complete" });
  assert.equal(await store.lines.add("user-line", "AB-1", "T2"), true);
  assert.equal(metaOf().site, undefined, "the meta stays without a site");
  assert.equal(store.lines.index()[0].site, undefined, "and so does memory");
});

test("the off write and the dropped pin keep the site in the meta (kvl7.29 e)", async () => {
  const off = await pinRig({ level: "complete", site: "x.test" }, "User T");
  assert.equal(await off.store.lines.rewrite("user-line", "AB-1", "Old T", "New T"), "detached");
  assert.deepEqual({ off: off.metaOf().off, site: off.metaOf().site }, { off: true, site: "x.test" });
  const dropped = await pinRig({ level: "complete", off: true, site: "x.test" }, "User T");
  dropped.fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual({ level: dropped.metaOf().level, site: dropped.metaOf().site }, { level: undefined, site: "x.test" });
});

test("rows() skips a stored id whose key is not a whole issue key, so it never reaches JQL (kvl7.45)", async () => {
  const { store } = await ticketStore({ records: [ticketRec("r-1", "AB-1"), { guid: "r-bad", name: "bad", props: { "Jira id": "x.test/X) OR project != Y", "Jira hash": "h" } }] });
  assert.deepEqual((await store.tickets.rows()).map((r) => r.key), ["AB-1"]);
});

test("recordName gives a record's name, and an empty string for an unknown guid (kvl7.52)", () => {
  const data = /** @type {any} */ (fakeData([ticketsColSeed([ticketRec("r-1", "A-1")])]));
  assert.equal(recordName(data, "r-1"), "A-1");
  assert.equal(recordName(data, "nope"), "");
});

/** One fetch-and-store of AB-1 at `level` with the real store, Jira answering `issue` (06ya). */
const syncOne = (/** @type {any} */ store, /** @type {any} */ issue, /** @type {string} */ level, /** @type {any} */ fields = undefined) => {
  const jira = fakeJira({ respond: () => ({ issues: [issue] }) });
  return upsertNow(/** @type {any} */ ({ jira, store, config: { site: SITE, template: "%key%", level: "minimal", targets: [], fields }, session: { issueCache: new Map(), timeZone: "UTC" }, now: () => 1_000_000 }), ["AB-1"], level);
};
const doc = (/** @type {string} */ text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const bodied = (/** @type {string} */ summary) => mkIssue("AB-1", { fields: { summary, description: doc("old description"), comment: { total: 1, comments: [{ id: "1", body: doc("old comment") }] } } });
/** The lines below the fields part. */
const bodyParts = (/** @type {any} */ rec) => body(rec).slice(body(rec).indexOf("[description]"));

test("a description removed from the level leaves no old text in the card (06ya)", async () => {
  const t = await ticketStore();
  await syncOne(t.store, bodied("one"), "extended");
  assert.deepEqual(bodyParts(t.tcol.records[0]), ["[description]", "old description"]);
  await syncOne(t.store, bodied("one"), "extended", { ...DEFAULT_FIELDS, extended: DEFAULT_FIELDS.extended.filter((f) => f.id !== "description") });
  assert.deepEqual(bodyParts(t.tcol.records[0]), ["[description]"]);
});

test("a ticket that went from complete to extended loses its old comments at its next change (06ya)", async () => {
  const t = await ticketStore();
  await syncOne(t.store, bodied("one"), "complete");
  assert.equal(bodyParts(t.tcol.records[0]).length, 4);
  await syncOne(t.store, bodied("two"), "extended");
  assert.deepEqual(bodyParts(t.tcol.records[0]), ["[description]", "old description", "[comments]"]);
});

test("a minimal create passes no body part (06ya)", async () => {
  const t = await ticketStore();
  /** @type {string[][]} */ const passed = [];
  const upsert = t.store.tickets.upsert;
  t.store.tickets.upsert = (/** @type {any} */ i, /** @type {any} */ o, /** @type {any} */ rendered) => (passed.push(Object.keys(rendered)), upsert(i, o, rendered));
  await syncOne(t.store, bodied("one"), "minimal");
  assert.deepEqual(passed, [["fieldsMd"]]);
});

// ---------------------------------------------------------------------------------------------
// A link that moves to another line by Enter or Backspace (0ya8), events in the probed order.
// ---------------------------------------------------------------------------------------------

const movedObj = (title = "Old T") => ({ type: "linkobj", text: { link: "https://x.test/browse/AB-1", title } });
const plain = (/** @type {string} */ text) => ({ type: "text", text });

/** linkedLine plus the event firers of a split and a join. */
async function splitRig() {
  const t = await linkedLine("x.test");
  const note = t.line.record;
  const ev = (/** @type {string} */ guid, /** @type {any[]} */ segments) => t.fire("lineitem.updated", { collectionGuid: "target-col", lineItemGuid: guid, source: { isLocal: true }, getSegments: () => segments, hasSegments: () => true });
  const mk = (/** @type {string} */ guid, /** @type {any[]} */ segments) => t.seam.mkLine(note, { guid, segments });
  /** Enter in front of the link: the old line loses it, the new line gets it. */
  const split = (/** @type {string} */ from, /** @type {string} */ to, segment = movedObj()) => {
    t.seam.byGuid.get(from).segments = [plain("a ")];
    mk(to, [segment]);
    ev(from, [plain("a ")]);
    ev(to, [segment]);
  };
  /** Backspace: the upper line gets the link, then the lower line is deleted. */
  const join = (/** @type {string} */ upper, /** @type {string} */ lower) => {
    const segments = [plain("a "), movedObj()];
    t.seam.byGuid.get(upper).segments = segments;
    ev(upper, segments);
    t.seam.byGuid.delete(lower);
    t.fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: lower, source: { isLocal: true } });
  };
  /** `line:level` of every index entry, and the number of index lines. */
  const state = () => ({ entries: t.store.lines.index().map((e) => `${e.line}:${e.level ?? ""}`).sort(), lines: t.line.record && [...t.seam.byGuid.values()].filter((l) => l.props["jira.link"]).length });
  return { ...t, note, ev, mk, split, join, state };
}

test("a split moves the entry and its pin to the new line, and a join moves them back (0ya8)", async () => {
  const t = await splitRig();
  await t.store.lines.add("user-line", "AB-1", "Old T", "complete");
  t.split("user-line", "new-line");
  await tick();
  assert.deepEqual(t.state(), { entries: ["new-line:complete"], lines: 1 });
  t.join("user-line", "new-line");
  await tick();
  assert.deepEqual(t.state(), { entries: ["user-line:complete"], lines: 1 });
});

test("a moved linkobj with another title is not indexed (0ya8)", async () => {
  const t = await splitRig();
  t.split("user-line", "new-line", movedObj("My own title"));
  await tick();
  assert.deepEqual(t.state(), { entries: [], lines: 0 });
});

test("a link in a plugin region is not indexed on edit (0ya8)", async () => {
  const t = await splitRig();
  t.seam.mkLine(t.note, { guid: "marker-1", props: { "jira.marker": "results" } });
  t.mk("region-line", [movedObj()]);
  t.ev("region-line", [movedObj()]);
  await tick();
  assert.deepEqual(t.state(), { entries: ["user-line:"], lines: 1 });
});

test("an off entry is no source for a moved link (0ya8)", async () => {
  const t = await splitRig();
  assert.equal(await t.store.lines.rewrite("user-line", "AB-1", "Other T", "New T"), "detached");
  t.mk("new-line", [movedObj()]);
  t.ev("new-line", [movedObj()]);
  await tick();
  assert.deepEqual(t.state(), { entries: [], lines: 1 });
});

test("a split and a join right after a plugin write keep the entry (0ya8)", async () => {
  const t = await splitRig();
  const written = [plain("a "), movedObj()];
  assert.equal(await t.store.lines.replaceSegments("user-line", written, t.line.segments), true);
  t.split("user-line", "new-line");
  await tick();
  t.join("user-line", "new-line");
  await tick();
  assert.deepEqual(t.state(), { entries: ["user-line:"], lines: 1 });
});

test("a split of an unpinned line takes no pin from another line with the same link (0ya8)", async () => {
  const t = await splitRig();
  t.mk("pinned-line", [movedObj()]);
  await t.store.lines.add("pinned-line", "AB-1", "Old T", "complete");
  t.split("user-line", "new-line");
  await tick();
  assert.deepEqual(t.state(), { entries: ["new-line:", "pinned-line:complete"], lines: 2 });
});

test("two updated events in one tick make one index line (0ya8)", async () => {
  for (const other of [false, true]) { // without and with a live source beside the dropped one
    const t = await splitRig();
    if (other) { t.mk("other-line", [movedObj()]); await t.store.lines.add("other-line", "AB-1", "Old T"); }
    t.split("user-line", "new-line");
    t.ev("new-line", [movedObj()]);
    await tick();
    assert.equal(t.state().lines, other ? 2 : 1, `live source: ${other}`);
  }
});

test("a line that Undo restores is tracked again although it is readable only later (hq7r)", async () => {
  const t = await splitRig();
  const read = t.data.getLineItem;
  let blind = 0;
  t.data.getLineItem = async (/** @type {string} */ guid) => (guid === "user-line" && blind-- > 0 ? null : read.call(t.data, guid));
  t.fire("lineitem.deleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual(t.state().entries, []);
  blind = 2; // live probe: null when the event fires
  t.fire("lineitem.undeleted", { collectionGuid: "target-col", lineItemGuid: "user-line", source: { isLocal: true } });
  await tick();
  assert.deepEqual(t.state().entries, ["user-line:"]);
});
