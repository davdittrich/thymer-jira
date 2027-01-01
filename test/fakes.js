// @ts-check
// The test doubles refresh.test.js runs against: a counting `jira` fake that replays scripted
// replies (and recorded fixtures), and an in-memory `store` with the same interface as
// src/store.js (state, lines, tickets, results — including its async signatures). Design File 21.

import { readFileSync } from "node:fs";
import { JiraError } from "../src/jira.js";
import { readStamp } from "../src/issue.js";
import { rewriteAction } from "../src/store.js";

/**
 * @param {{ respond?: (jql: string, fields: string[]) => { issues?: any[] } | never, me?: any, meError?: unknown, fieldList?: Array<{ id: string, name: string }>, fieldsError?: unknown }} [opts] `fieldList` is what fields() answers, `fieldsError` what it throws
 * `respond` may throw a JiraError to script a failure; every call is recorded for the G5 counts.
 */
export function fakeJira(opts = {}) {
  /** @type {Array<{ jql: string, fields: string[] }>} */ const calls = [];
  const respond = opts.respond ?? (() => ({ issues: [] }));
  return {
    calls,
    cancelled: () => false,
    cloudId: "", // the real client's default until a lookup lands (src/jira.js); consumers can rely on the field existing
    get requestCount() {
      return calls.length;
    },
    me: async () => {
      calls.push({ jql: "me", fields: [] });
      if (opts.meError) throw opts.meError;
      return opts.me ?? { timeZone: "UTC" };
    },
    fields: async () => {
      calls.push({ jql: "fields", fields: [] });
      if (opts.fieldsError) throw opts.fieldsError;
      return opts.fieldList ?? [];
    },
    async *search(/** @type {string} */ jql, /** @type {string[]} */ fields) {
      calls.push({ jql, fields });
      const r = respond(jql, fields);
      for (const issue of r.issues ?? []) yield issue;
    },
  };
}

/** A JiraError for the fakes; message never matters in tests. @param {any} kind @param {number} [retryAfterMs] */
export const jiraErr = (kind, retryAfterMs) => new JiraError(/** @type {any} */ (kind), `fake ${String(kind)}`, retryAfterMs == null ? undefined : { retryAfterMs });

/** A Jira issue in the captured response shape: everything lives under `fields`, `updated` included (thymer-jira-qxh); `over` wins per key. @param {string} key @param {any} [over] */
export const mkIssue = (key, { updated = "2026-12-01T10:00:00.000+0000", fields, ...rest } = {}) => ({
  ...rest,
  key,
  fields: { summary: `summary of ${key}`, status: { name: "To Do" }, updated, ...(/** @type {any} */ (fields) ?? {}) },
});

/** A recorded P0.7 fixture issue, scrubbed by probes/scrub.mjs (allow-list) before commit. @param {string} name the key without the "issue-" prefix */
export const loadFixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/issue-${name}.json`, import.meta.url), "utf8"));

/** One seeded link-index entry; `level` is a pin, `off` an entry kept under a user-edited title. @typedef {{ line: string, page: string, key: string, title: string, level?: string, off?: boolean, site?: string }} SeedEntry */
/** One seeded ticket row: the stamp string split as store.tickets.rows() returns it. @typedef {{ key: string, hash: string, parts?: { description?: string, comments?: string }, level?: "minimal" | "extended" | "complete", setId?: string }} SeedTicket */
/**
 * The in-memory store seed.
 * @typedef {object} StoreSeed
 * @property {SeedEntry[]} [links]
 * @property {SeedTicket[]} [tickets] the rows of the hidden ticket store
 * @property {Record<string, Array<{ key: string, title?: string }>>} [notes] result-note guid to the result lines its region holds; a guid absent here is a note that no longer exists
 * @property {Record<string, { keys: string[], signature: string }>} [tables] result-note guid to the table its region holds; the guid must be in `notes` too
 * @property {string[] | true} [failUpserts] keys whose ticket upsert throws, or true for every key
 * @property {boolean} [embedsOff] embeds.ok() is false (the startup self-check failed)
 * @property {{ round?: number, reconciled?: number, watermarks?: Record<string, { wm: number | null, fp: string | null, behind?: number }> }} [state]
 * @property {string[]} [recentlyEdited]
 * @property {Map<string, string>} [editedTitles]
 */
/**
 * The in-memory store, shaped as src/store.js returns it. Seed shape:
 * - `links`: link-index entries `{ line, page, key, title }`
 * - `tickets`: rows of the hidden ticket store `{ key, hash, parts }`
 * - `notes`: result-note guid to its region's lines `{ key, title }`
 * - `state`: `{ round, reconciled, watermarks: Record<id, {wm, fp, behind?}> }`
 * Counters live on `writes` for the G5 checks; `log` lists every write to the ticket store and to
 * a note in call order, so a test can prove the one guard that matters: nothing else is written.
 * @param {StoreSeed} [seed]
 */
export function fakeStore(seed = {}) {
  /** @type {Map<string, { line: string, page: string, key: string, title: string, level?: string, off?: boolean, site?: string }>} */
  const links = new Map((seed.links ?? []).map((e) => [`${e.line}|${e.key}`, { ...e }]));
  /** @type {Map<string, { key: string, hash: string, parts: { description?: string, comments?: string }, level?: "minimal" | "extended" | "complete", setId?: string }>} */
  const rows = new Map((seed.tickets ?? []).map((r) => [r.key, { key: r.key, hash: r.hash, parts: { ...(r.parts ?? {}) }, level: r.level, setId: r.setId }]));
  /** @type {Map<string, Array<{ key: string, title: string, url?: string }>>} */
  const notes = new Map(Object.entries(seed.notes ?? {}).map(([guid, lines]) => [guid, lines.map((l) => ({ key: l.key, title: l.title ?? l.key }))]));
  /** The table of a table note, as results.writeTable left it. @type {Map<string, { keys: string[], signature: string, md: string }>} */
  const tables = new Map(Object.entries(seed.tables ?? {}).map(([guid, t]) => [guid, { ...t, md: "" }]));
  /** @type {Array<{ kind: "ticket" | "note", id: string }>} */ const log = [];
  const state = { ...(seed.state ?? {}) };
  /** @type {Record<string, { wm: number | null, fp: string | null, behind?: number }>} */
  const watermarks = { ...(state.watermarks ?? {}) };
  /** @type {Set<string>} */ const recentlyEdited = new Set(seed.recentlyEdited ?? []);
  /** line guid to the title its linkobj segment shows now, when a test seeds a user edit. */
  /** @type {Map<string, string>} */ const editedTitles = seed.editedTitles ?? new Map();
  /** @type {{ upserts: number, rewrites: number, results: number, adds: number }} */
  const writes = { upserts: 0, rewrites: 0, results: 0, adds: 0 };
  /** Every `rendered` object an upsert received, for the lazy-conversion checks. */
  /** @type {Array<Record<string, string> | undefined>} */ const renderedSeen = [];
  /** Every upsert with the owned() result it carried, in call order: a test reads the level from own.parts. @type {Array<{ key: string, own: any, rendered: any }>} */
  const upserted = [];
  /** Every tickets.trashOrphans call of the round, in order. @type {Array<{ regionKeys: Set<string>, skip: Set<string>, max: number, ownsRound: () => Promise<boolean>, owned: boolean }>} */
  const orphanCalls = [];
  /** Every results.write call's note guid and entries (recordGuid included), in call order. @type {Array<{ guid: string, entries: Array<{ key: string, url: string, title?: string, recordGuid?: string | null }> }>} */
  const resultEntries = [];

  /** Every line insertAfter made, and every embeds.ensure call, in order (kvl7.14). @type {Array<{ after: string, segments: any[], guid: string }>} */ const inserted = [];
  /** @type {Array<{ line: string, record: string | null, note?: string, held?: any }>} */ const ensured = [];

  /** Every lines.write call of a line command, in order (kvl7.18). @type {Array<[string, string]>} */ const typed = [];

  const store = {
    inserted,
    ensured,
    typed,
    embeds: {
      ok: () => seed.embedsOff !== true,
      ensure: async (/** @type {string} */ line, /** @type {string | null} */ record, /** @type {string} [note] */ note, /** @type {any} [held] */ held) => (seed.embedsOff === true ? false : (ensured.push({ line, record, note, held }), true)), // like the real ensure: a no-op with embeds off
    },
    resultEntries,
    writes,
    orphanCalls,
    renderedSeen,
    upserted,
    links,
    rows,
    notes,
    tables,
    log,
    recentlyEdited,
    state: {
      getRound: async () => (typeof state.round === "number" ? state.round : null),
      setRound: async (/** @type {number} */ ms) => ((state.round = ms), true),
      getWatermark: async (/** @type {string} */ id) => watermarks[id] ?? null,
      setWatermark: async (/** @type {string} */ id, /** @type {number | null} */ wm, /** @type {string | null} */ fp = null, /** @type {number | null} */ behind = null) => {
        if (wm == null && fp == null) delete watermarks[id];
        else watermarks[id] = { wm, fp, ...(behind == null ? {} : { behind }) };
        return true;
      },
      getReconciled: async () => (typeof state.reconciled === "number" ? state.reconciled : null),
      setReconciled: async (/** @type {number} */ ms) => ((state.reconciled = ms), true),
    },
    lines: {
      index: () => [...links.values()].filter((e) => !e.off), // off entries stay out, as in src/store.js
      pins: () => {
        /** @type {Map<string, string[]>} */ const out = new Map();
        for (const e of links.values()) if (e.level) out.set(e.key, [...(out.get(e.key) ?? []), e.level]); // off entries too (kvl7.21)
        return out;
      },
      add: async (/** @type {string} */ line, /** @type {string} */ key, /** @type {string} */ title, /** @type {string} [level] */ level) => {
        const level0 = level ?? links.get(`${line}|${key}`)?.level; // an add without a level keeps the pin
        links.set(`${line}|${key}`, { line, page: "p", key, title, ...(level0 ? { level: level0 } : {}) });
        writes.adds++;
        return true;
      },
      eligibleForPaste: async () => true,
      /** Records the text a line command wrote (kvl7.18). @param {string} line @param {string} text */
      write: async (line, text) => (typed.push([line, text]), true),
      readSegments: async (/** @type {string} */ _line) => null,
      /** Compare-and-set as in src/store.js, against readSegments. @param {string} line @param {any[]} _segments @param {any[]} expected @returns {Promise<boolean>} */
      replaceSegments: async (line, _segments, expected) => JSON.stringify(await store.lines.readSegments(line)) === JSON.stringify(expected),
      /** Records the line and answers a handle with a fresh guid, as store.lines.insertAfter does. @param {string} after @param {any[]} segments */
      insertAfter: async (after, segments) => {
        const made = { guid: `new-${inserted.length + 1}` };
        inserted.push({ after, segments, guid: made.guid });
        return made;
      },
      isSelfWrite: () => false,
      isHidden: (/** @type {string | null} */ _g) => false,
      isOwnWrite: (/** @type {any} */ _ev) => false,
      // The decision table is owned by src/store.js rewriteAction(); this only replays it in memory (thymer-jira-rwg).
      rewrite: async (/** @type {string} */ line, /** @type {string} */ key, /** @type {string} */ oldTitle, /** @type {string} */ newTitle) => {
        const e = links.get(`${line}|${key}`);
        const shown = editedTitles.get(line) ?? e?.title ?? ""; // the segment's live title when seeded
        const action = rewriteAction({ recentlyEdited: recentlyEdited.has(line), present: Boolean(e), shownTitle: shown, oldTitle, newTitle });
        if (action === "detached") {
          links.delete(`${line}|${key}`);
          return "detached";
        }
        if (action === "deferred") return "deferred";
        if (action === "indexed" && e) {
          e.title = newTitle;
          writes.adds++;
          return "written";
        }
        if (action !== "written" || !e) return "skipped"; // unreachable: written implies the entry exists
        e.title = newTitle;
        writes.rewrites++;
        return "written";
      },
    },
    // The ticket store, as src/store.js tickets: rows, upsert, guidOf, ids. The stamp is kept as the row
    // owned() computed (hash and parts), which is what readStamp returns for the real stored string.
    tickets: {
      rows: async () => [...rows.values()].map((r) => ({ key: r.key, hash: r.hash, parts: { ...r.parts }, level: r.level, setId: r.setId ?? "" })),
      upsert: async (/** @type {any} */ issue, /** @type {any} */ own, /** @type {any} */ rendered) => {
        if (seed.failUpserts === true || (Array.isArray(seed.failUpserts) && seed.failUpserts.includes(issue.key))) throw new Error(`write ${issue.key} failed`);
        renderedSeen.push(rendered);
        rows.set(issue.key, { key: issue.key, hash: own?.hash ?? "", parts: { ...(own?.parts ?? {}) }, ...(own?.stamp ? { level: readStamp(own.stamp).level, setId: readStamp(own.stamp).setId } : {}) });
        upserted.push({ key: issue.key, own, rendered });
        log.push({ kind: "ticket", id: issue.key });
        writes.upserts++;
        return true;
      },
      guidOf: (/** @type {string} */ key) => (rows.has(key) ? `g-${key}` : null),
      // The orphan pass is src/store.js's rule; the refresh tests only read what the round hands it. `owned` is ownsRound() at call time.
      trashOrphans: async (/** @type {any} */ o) => {
        orphanCalls.push({ ...o, owned: await o.ownsRound() });
      },
    },
    // The result notes, as src/store.js results: read and write. A guid that is not a seeded note is
    // a note that no longer exists. write replays the real one: the region ends up holding exactly
    // the entries, in entry order, so a key not among them loses its line.
    results: {
      gone: (/** @type {string} */ guid) => !notes.has(guid),
      read: async (/** @type {string} */ guid) => {
        const lines = notes.get(guid);
        const table = tables.get(guid);
        return lines ? { keys: [...new Set([...lines.map((l) => l.key), ...(table?.keys ?? [])])], lines: lines.map((l) => l.key), ...(table ? { signature: table.signature } : {}) } : { gone: true };
      },
      write: async (/** @type {string} */ guid, /** @type {Array<{ key: string, url: string, title?: string, recordGuid?: string | null }>} */ entries) => {
        const lines = notes.get(guid);
        if (!lines) return { gone: true };
        resultEntries.push({ guid, entries: entries.map((e) => ({ ...e })) });
        const seen = new Set();
        const next = [];
        for (const e of entries) {
          if (seen.has(e.key)) continue;
          seen.add(e.key);
          next.push({ key: e.key, url: e.url, title: e.title ?? lines.find((l) => l.key === e.key)?.title ?? e.key });
        }
        notes.set(guid, next);
        tables.delete(guid);
        log.push({ kind: "note", id: guid });
        writes.results++;
        return { keys: next.map((l) => l.key) };
      },
      writeTable: async (/** @type {string} */ guid, /** @type {string[]} */ keys, /** @type {string} */ signature, /** @type {string} */ md) => {
        if (!notes.has(guid)) return { gone: true };
        notes.set(guid, []);
        tables.set(guid, { keys, signature, md });
        log.push({ kind: "note", id: guid });
        writes.results++;
        return { keys, changed: 1 };
      },
    },
  };
  return store;
}

/** The importer keeps this many rows of a table, the header included, and still answers true. */
const IMPORT_ROWS = 200;

/**
 * The lines insertFromMarkdown makes of a GFM table (probe rows pzyi, kvl7.25 and h5tq): `table` holds
 * rows, columns and cells as direct children; a cell guid is its row's and its column's guid, each
 * without the first character, joined by a hyphen; the text is a child line of the cell, and an
 * empty cell gets no line at all. `mk` makes one line; it is called in display order.
 * @param {string} md @param {(o: { guid?: string, parentGuid?: string, type: string, segments?: any[] }) => any} mk
 */
export function importTable(md, mk) {
  const grid = md.split("\n").filter((_, i) => i !== 1).slice(0, IMPORT_ROWS).map((line) => line.split(/(?<=(?<!\\)(?:\\\\)*)\|/).slice(1, -1).map((c) => c.trim()));
  const table = mk({ type: "table" });
  const columns = grid[0].map(() => mk({ type: "table-column", parentGuid: table.guid }));
  const rows = grid.map(() => mk({ type: "table-row", parentGuid: table.guid }));
  for (const [r, cells] of grid.entries()) for (const [c, text] of cells.entries()) {
    if (!text) continue;
    const cell = mk({ type: "table-cell", parentGuid: table.guid, guid: `${rows[r].guid.slice(1)}-${columns[c].guid.slice(1)}` });
    const link = /^\[(.+)\]\((.+)\)$/.exec(text);
    const plain = (/** @type {string} */ s) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
    mk({ type: "text", parentGuid: cell.guid, segments: [link ? { type: "linkobj", text: { link: link[2], title: plain(link[1]) } } : { type: "text", text: plain(text) }] });
  }
  return table;
}

/**
 * A data-seam adapter for the REAL src/store.js records()/upsert code (thymer-jira-s8p): enough of
 * the PluginDataAPI for identity and property logic, shaped by the live inspection of 2026-12-16 —
 * createRecord is synchronous and returns a guid; getRecord is synchronous; prop() resolves by
 * field label. Line APIs are NOT modelled beyond empty listings: their real semantics (fresh-handle
 * deletes, saveConfiguration invalidation) exist only live — see thymer-jira-pgq/ard.
 * Seeds are plain objects { guid, name?, config: { fields, custom? }, records?: [{ guid, name?, props }] };
 * assertions read the same objects back.
 * @param {any[]} seeds
 */
export function fakeData(seeds = []) {
  /** @type {Map<string, any>} */ const byGuid = new Map();
  for (const c of seeds) {
    /** @param {any} r */
    const wire = (r) => {
      r.props ??= {};
      r.getName = () => r.name ?? "";
      r.prop = (/** @type {string} */ label) => ({
        set: (/** @type {any} */ v) => { r.props[label] = v; },
        text: () => (typeof r.props[label] === "string" ? r.props[label] : null),
        choiceLabel: () => null, // choice resolution needs the collection config; not modelled (s8p scope)
      });
      r.getLineItems = async () => [];
      byGuid.set(r.guid, r);
      return r;
    };
    c.records = (c.records ?? []).map(wire);
    c.getGuid = () => c.guid;
    c.getName = () => c.name ?? "";
    c.getAllRecords = async () => c.records;
    c.createRecord = (/** @type {string} */ name) => { const r = wire({ guid: `g-${Math.random().toString(36).slice(2, 10)}`, name }); c.records.push(r); return r.guid; };
    c.getConfiguration = () => c.config ?? { fields: [], custom: {} };
    c.saveConfiguration = async () => true;
  }
  return {
    getAllCollections: async () => seeds,
    getRecord: (/** @type {string} */ guid) => byGuid.get(guid) ?? null,
    createCollection: async () => { throw new Error("fakeData: unexpected createCollection — seed the marker collections"); },
  };
}