// @ts-check
// Unit tests for src/refresh.js with the fakes from test/fakes.js: every rule of design File 20
// plus the G5 efficiency checks. node --test, no SDK, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ISSUE_CACHE_MAX, blockedBy, cacheIssue, gatesOpen, pasteFailureAction, refresh, upsertNow } from "../src/refresh.js";
import { NOT_FOUND, linkTitle, owned, parseJiraTime, readStamp } from "../src/issue.js";
import { NOT_FOUND_TTL_MS } from "../src/paste.js";
import { expiring } from "../src/store.js";
import { fakeJira, fakeStore, jiraErr, loadFixture, mkIssue } from "./fakes.js";

const T0 = Date.parse("2026-12-15T12:00:00Z");
const SITE = "exampleco.atlassian.net";
const UPDATED_1 = "2026-12-01T10:00:00.000Z";
const TEMPLATE = "%key% %summary%";

/** @returns {() => number} a clock the test can move */
function fixedNow(start = T0) {
  let t = start;
  return () => t;
}

/** @param {any[]} [targets] @param {Record<string, any>} [over] */
function cfg(targets = [], over = {}) {
  return { site: SITE, template: TEMPLATE, level: "minimal", targets, ...over };
}

const target1 = { id: "t1", jql: "project = PROJ", note: "n1", level: "minimal" };
const target2 = { id: "t2", jql: "project = OTHER", note: "n2", level: "minimal" };

function newSession(over = {}) {
  return { issueCache: new Map(), notFound: expiring(NOT_FOUND_TTL_MS), lastIssue: null, timeZone: null, authHalt: false, localCooldownUntil: 0, running: false, ...over };
}

/** Wraps store.lines.rewrite so line `line` throws; every other line reaches the real rewrite. */
/** @param {any} store @param {string} line */
function failRewrite(store, line) {
  const realRewrite = store.lines.rewrite.bind(store.lines);
  store.lines.rewrite = async (/** @type {any[]} */ ...args) => {
    if (args[0] === line) throw new Error("segment gone");
    return /** @type {any} */ (realRewrite(...args));
  };
}

/**
 * A respond for a Jira whose A-1 and B-2 chunk 400s: the pair fails, both halves fail, and the bare
 * A-1 leaf throws `leaf` (bad-request: genuinely bad -> not found; missing: the key is gone -> not
 * found, the round continues). The bare B-2 leaf succeeds -> abort and surface.
 * @param {string} leaf
 */
const bisect400 = (leaf) => (/** @type {string} */ jql) => {
  if ((jql.includes("A-1") && jql.includes("B-2")) || jql === "key in (A-1)" || jql === "key in (B-2)") throw jiraErr("bad-request");
  if (jql === "key = A-1") throw jiraErr(leaf);
  return { issues: [] };
};

/**
 * A Jira over a small world of issues, answering like the real one: a query whose JQL holds a key
 * of `queries` matches the keys listed there (Jira's order), `key in (...)` matches those keys,
 * `updated >= "..."` filters (UTC, minute precision), `ORDER BY updated ASC` sorts oldest first.
 * `hook` runs first: it may throw a JiraError or return a reply of its own.
 * @param {Record<string, string[]>} queries @param {Record<string, any>} world
 * @param {(jql: string, fields: string[]) => { issues?: any[] } | undefined} [hook]
 */
function jiraOver(queries, world, hook = () => undefined) {
  return fakeJira({
    respond: (jql, fields) => {
      const scripted = hook(jql, fields);
      if (scripted) return scripted;
      const since = /updated >= "([^"]+)"/.exec(jql);
      const floor = since ? Date.parse(`${since[1].replace(" ", "T")}:00Z`) : 0;
      const keyIn = /key in \(([^)]*)\)/.exec(jql);
      const fragment = Object.keys(queries).find((q) => jql.includes(q));
      const keys = keyIn ? keyIn[1].split(", ") : fragment ? queries[fragment] : [];
      let hit = keys.map((k) => world[k]).filter((i) => i && parseJiraTime(i.fields.updated) >= floor);
      if (/ORDER BY updated ASC$/.test(jql)) hit = [...hit].sort((a, b) => parseJiraTime(a.fields.updated) - parseJiraTime(b.fields.updated));
      return { issues: hit };
    },
  });
}

/** True for a key-only membership query of a target (step 0). @param {string} jql @param {string[]} fields */
const isMembership = (jql, fields) => fields.length === 1 && fields[0] === "key" && !jql.startsWith("key");
/** True for a target's updated batch (step 1). @param {string} jql */
const isBatch = (jql) => /ORDER BY updated ASC$/.test(jql);

/** Runs one round with a settled time zone. @param {any} jira @param {any} store @param {any[]} targets @param {{ reconcile?: boolean, session?: any, config?: Record<string, any> }} [o] */
const round = (jira, store, targets, { reconcile = false, session = newSession({ timeZone: "UTC" }), config = {} } = {}) =>
  refresh({ jira, store, config: cfg(targets, config), session, now: fixedNow(), reconcile });

/** A seeded ticket row exactly as a stored stamp of `level` reads back. @param {any} issue @param {string} level */
const rowOf = (issue, level) => ({ key: issue.key, ...readStamp(owned(level, issue).stamp) });

/** The links watermark a store holds after a round: its fingerprint is the one loadWatermarks builds. @param {number} wm */
const linkWm = (wm) => ({ links: { wm, fp: JSON.stringify({ template: TEMPLATE, site: SITE }) } });

// ---------------------------------------------------------------- blockedBy

test("blockedBy names the first closed gate: no-token, site-mismatch, auth-halt, cooldown, running, recent", () => {
  const base = { now: T0 + 600_001, round: T0, running: false, authHalt: false, hasToken: true, siteMismatch: false, localCooldownUntil: 0 };
  assert.equal(blockedBy(base), null);
  assert.equal(blockedBy({ ...base, hasToken: false }), "no-token");
  assert.equal(blockedBy({ ...base, siteMismatch: true }), "site-mismatch");
  assert.equal(blockedBy({ ...base, running: true }), "running");
  assert.equal(blockedBy({ ...base, authHalt: true }), "auth-halt");
  assert.equal(blockedBy({ ...base, localCooldownUntil: T0 + 700_000 }), "cooldown");
  assert.equal(blockedBy({ ...base, round: T0 + 600_001 }), "recent"); // 10 minutes old or more only
  assert.equal(blockedBy({ ...base, round: null }), null); // no round yet
});

test("gatesOpen owns the gate set paste shares with a round — token, mismatch, halt, cooldown", () => {
  const base = { now: T0 + 60_001, hasToken: true, siteMismatch: false, authHalt: false, localCooldownUntil: 0 };
  assert.equal(gatesOpen(base), true);
  assert.equal(gatesOpen({ ...base, hasToken: false }), false);
  assert.equal(gatesOpen({ ...base, siteMismatch: true }), false);
  assert.equal(gatesOpen({ ...base, authHalt: true }), false);
  assert.equal(gatesOpen({ ...base, localCooldownUntil: T0 + 70_000 }), false);
  // round-age and running belong to blockedBy alone: paste fires per local edit and must not inherit them.
});

test("pasteFailureAction maps every failure class of the paste journey", () => {
  assert.equal(pasteFailureAction(jiraErr("auth")), "auth"); // halt the device until a new token passes
  assert.equal(pasteFailureAction(jiraErr("missing")), "skip"); // negative-cache bare text, keep going
  assert.equal(pasteFailureAction(jiraErr("bad-request")), "skip");
  for (const kind of ["rate", "server", "network", "forbidden", "invalid-reply", "cloud-id"]) {
    assert.equal(pasteFailureAction(jiraErr(kind)), "stop"); // cooldown, end the batch
  }
  assert.equal(pasteFailureAction(new Error("plain")), "stop"); // not a JiraError at all
  assert.equal(pasteFailureAction("boom"), "stop");
  assert.equal(pasteFailureAction(null), "stop");
});

test("cacheIssue evicts oldest-first past the cap so a long session stays bounded (u2y)", () => {
  const session = { issueCache: new Map(), notFound: expiring(NOT_FOUND_TTL_MS) };
  for (let i = 0; i < ISSUE_CACHE_MAX + 5; i++) cacheIssue(session, `K-${i}`, { key: `K-${i}` });
  assert.equal(session.issueCache.size, ISSUE_CACHE_MAX);
  assert.equal(session.issueCache.has("K-0"), false, "the oldest inserted goes first");
  assert.ok(session.issueCache.has(`K-${ISSUE_CACHE_MAX + 4}`), "the newest stays");
});

// ---------------------------------------------------------------- first rounds and watermarks

test("a first round locks jira.round, queries with the epoch restriction and sets watermarks", async () => {
  const world = { "A-1": mkIssue("A-1", { updated: UPDATED_1 }), "A-2": mkIssue("A-2") };
  const jira = jiraOver({ "project = PROJ": ["A-1", "A-2"] }, world);
  const store = fakeStore({ notes: { n1: [] } });
  const session = newSession();
  const res = await refresh({ jira, store, config: cfg([target1]), session, now: fixedNow(), reconcile: false });

  assert.equal(res.fetched, 2);
  assert.equal(res.written, 2); // both are creates
  assert.equal(jira.requestCount, 3); // me() for the time zone, the key-only membership, the target batch
  const calls = jira.calls.filter((c) => c.jql !== "me");
  assert.ok(isMembership(calls[0].jql, calls[0].fields), "step 0 asks the membership first");
  assert.ok(calls[0].jql.includes('updated >= "1970-01-01 00:00"'), `unbounded JQL is rejected, so the membership carries a restriction: ${calls[0].jql}`);
  assert.ok(isBatch(calls[1].jql) && calls[1].jql.includes('updated >= "1970-01-01 00:00"'), `the first batch still carries a restriction: ${calls[1].jql}`);
  assert.deepEqual(calls[1].fields, ["summary", "status", "updated"]);
  const wm = await store.state.getWatermark("t1");
  assert.equal(wm?.wm, Date.parse(UPDATED_1)); // the largest updated seen
  assert.ok(wm?.fp && wm.fp !== "stale");
  assert.equal(await store.state.getRound(), T0);
  assert.equal(await store.state.getReconciled(), T0); // round 1 initialises it
  assert.equal(session.timeZone, "UTC");
  assert.ok(session.issueCache.has("A-1") && session.issueCache.has("A-2"));
});

test("me.timeZone is fetched once per round, not per query", async () => {
  const store = fakeStore({ notes: { n1: [], n2: [] } });
  const jira = fakeJira();
  await refresh({ jira, store, config: cfg([target1, target2]), session: newSession(), now: fixedNow(), reconcile: false });
  assert.equal(jira.calls.filter((c) => c.jql === "me").length, 1);
});

test("a stale target fingerprint clears its watermark and refetches from the epoch", async () => {
  const store = fakeStore({ notes: { n1: [] }, tickets: [{ key: "A-1", hash: "x" }], state: { watermarks: { t1: { wm: T0 - 86_400_000, fp: "stale" } } } });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") });
  await round(jira, store, [target1]);
  assert.ok(jira.calls.find((c) => isBatch(c.jql))?.jql.includes('updated >= "1970-01-01 00:00"'));
});

test("a template change clears the link watermark and the issue cache", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 old" }], state: { watermarks: { links: { wm: T0 - 1000, fp: "stale-fp" } } } });
  const session = newSession({ timeZone: "UTC" });
  session.issueCache.set("JUNK", mkIssue("JUNK"));
  await refresh({ jira: fakeJira(), store, config: cfg(), session, now: fixedNow(), reconcile: false });
  assert.equal(await store.state.getWatermark("links"), null);
  assert.equal(session.issueCache.has("JUNK"), false);
});

test("a changed site, level, note or template clears the target watermark (fpOf)", async () => {
  for (const change of [{ site: "other.atlassian.net" }, { level: "extended" }, { note: "n2" }, { template: "%key%" }]) {
    const store = fakeStore({ notes: { n1: [], n2: [] } });
    const session = newSession({ timeZone: "UTC" });
    const world = { "A-1": mkIssue("A-1") };
    // Round one establishes the fingerprint under the original config.
    await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [target1], { session });
    assert.ok((await store.state.getWatermark("t1"))?.fp);
    // Round two changes one field of the config: the watermark must be stale, so the batch restarts at the epoch.
    const { site, template, ...targetChange } = /** @type {any} */ (change);
    const jira2 = jiraOver({ "project = PROJ": ["A-1"] }, world);
    await round(jira2, store, [{ ...target1, ...targetChange }], { session, config: { ...(site ? { site } : {}), ...(template ? { template } : {}) } });
    assert.ok(jira2.calls.find((c) => isBatch(c.jql))?.jql.includes('updated >= "1970-01-01 00:00"'), JSON.stringify(change));
  }
});

test("a default query level resolves to the config level read at the start of the round (kvl7.8)", async () => {
  const jira = fakeJira();
  await round(jira, fakeStore({ notes: { n1: [] } }), [{ ...target1, level: "default" }], { config: { level: "extended" } });
  const batch = jira.calls.find((c) => isBatch(c.jql));
  assert.ok(batch?.fields.includes("description") && !batch.fields.includes("comment"), String(batch?.fields));
});

test("a target with a blank JQL or no note is skipped without a request (kvl7.8)", async () => {
  const jira = fakeJira();
  const store = fakeStore({ notes: { n1: [] } });
  const res = await round(jira, store, [{ ...target1, jql: "   " }, { ...target2, note: "" }]);
  assert.equal(jira.calls.length, 0);
  assert.equal(res.errors, undefined);
  assert.equal(store.writes.results, 0);
});

// ---------------------------------------------------------------- tickets and result notes (kvl7.8)

test("a round writes tickets and one region and nothing else; the note holds the keys in query order (kvl7.8)", async () => {
  const world = { "A-1": mkIssue("A-1", { updated: "2026-12-01T10:00:00.000Z" }), "B-2": mkIssue("B-2", { updated: "2026-12-02T10:00:00.000Z" }), "C-3": mkIssue("C-3", { updated: "2026-12-03T10:00:00.000Z" }) };
  const store = fakeStore({ notes: { n1: [] } });
  const res = await round(jiraOver({ "project = PROJ": ["C-3", "A-1", "B-2"] }, world), store, [target1]);
  assert.equal(res.errors, undefined);
  assert.equal(store.writes.upserts, 3);
  assert.deepEqual([...store.rows.keys()].sort(), ["A-1", "B-2", "C-3"]);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["C-3", "A-1", "B-2"], "the lines follow the query, not the update order");
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.title), ["C-3 summary of C-3", "A-1 summary of A-1", "B-2 summary of B-2"]);
  assert.equal(store.notes.get("n1")?.[0].url, `https://${SITE}/browse/C-3`);
  assert.ok(store.log.every((w) => (w.kind === "ticket" && ["A-1", "B-2", "C-3"].includes(w.id)) || (w.kind === "note" && w.id === "n1")), JSON.stringify(store.log));
  assert.equal(store.log.filter((w) => w.kind === "note").length, 1);
  assert.equal(/** @type {any} */ (store).records, undefined, "the fake has no user-collection write path");
});

test("a complete-level status change on a seeded stamp renders neither body part (c3u at refresh level)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const changed = { ...fx, fields: { ...fx.fields, status: { name: "Done" } } };
  const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(fx, "complete")] });
  const res = await round(jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: changed }), store, [{ ...target1, level: "complete" }]);
  assert.equal(res.written, 1);
  assert.equal(store.renderedSeen.length, 1);
  assert.equal(store.renderedSeen[0]?.descriptionMd, undefined);
  assert.equal(store.renderedSeen[0]?.commentsMd, undefined);
  assert.notEqual(store.rows.get(fx.key)?.hash, rowOf(fx, "complete").hash, "the status change did update the row");
});

test("a key that left the query loses its line; a truncated membership deletes no line and says so (kvl7.8)", async () => {
  const world = { "A-1": mkIssue("A-1") };
  const store = fakeStore({ notes: { n1: [{ key: "A-1" }, { key: "OLD-9" }] }, tickets: [{ key: "OLD-9", hash: "h" }] });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [target1]);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"], "OLD-9 left the query");

  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const tickets = many.slice(0, 500).map((key) => ({ key, hash: "h" })); // all but the key past the cap have a record
  const big = fakeStore({ notes: { n1: [{ key: "OLD-1" }] }, tickets });
  const manyWorld = Object.fromEntries(many.map((k) => [k, mkIssue(k)]));
  const res = await round(jiraOver({ "project = PROJ": many }, manyWorld, (jql) => (isBatch(jql) ? { issues: [] } : undefined)), big, [target1]);
  const lines = big.notes.get("n1")?.map((l) => l.key) ?? [];
  assert.ok(lines.includes("OLD-1"), "a truncated membership removes no line");
  assert.deepEqual(lines.slice(0, 500), many.slice(0, 500), "the keys within the cap keep the query order, the unproven line follows");
  assert.ok(!lines.includes("M-500"), "a key past the cap is not known to belong");
  assert.ok(res.errors?.some((e) => /target "t1".*500.*not removed/.test(String(e instanceof Error ? e.message : e))), "the cap is reported");
});

test("a key in the membership with no record is fetched by key and upserted before its line is written (kvl7.8)", async () => {
  const world = { "A-1": mkIssue("A-1") };
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, world, (jql) => (isBatch(jql) ? { issues: [] } : undefined));
  const store = fakeStore({ notes: { n1: [] } });
  await round(jira, store, [target1]);
  assert.ok(jira.calls.some((c) => c.jql === "key in (A-1)"), "fetched by key, without an updated filter");
  assert.deepEqual(store.log, [{ kind: "ticket", id: "A-1" }, { kind: "note", id: "n1" }]);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"]);
});

test("a result line the user deleted comes back with its full title when the ticket did not change (kvl7.42)", async () => {
  const world = { "A-1": mkIssue("A-1") };
  const template = "%key% %status% %summary%";
  const store = fakeStore({ notes: { n1: [] } });
  const batchEmpty = (/** @type {string} */ jql) => (isBatch(jql) ? { issues: [] } : undefined);
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world, batchEmpty), store, [target1], { config: { template } });
  const full = linkTitle(world["A-1"], template);
  assert.equal(store.notes.get("n1")?.[0].title, full, "round 1 fetched the ticket: its line is titled");
  const upserts = store.writes.upserts;
  store.notes.set("n1", []); // the user deleted the line
  const jira2 = jiraOver({ "project = PROJ": ["A-1"] }, world, batchEmpty);
  await round(jira2, store, [target1], { config: { template }, session: newSession({ timeZone: "UTC" }) });
  assert.equal(store.notes.get("n1")?.[0].title, full, "a new session has no cache, the ticket did not change");
  assert.equal(jira2.calls.filter((c) => c.jql === "key in (A-1)").length, 1, "asked by key, once");
  assert.equal(store.writes.upserts, upserts, "an unchanged ticket is not written");
  const jira3 = jiraOver({ "project = PROJ": ["A-1"] }, world, batchEmpty);
  await round(jira3, store, [target1], { config: { template }, session: newSession({ timeZone: "UTC" }) });
  assert.ok(!jira3.calls.some((c) => c.jql === "key in (A-1)"), "every line exists: no extra request");
  assert.equal(store.notes.get("n1")?.[0].title, full);
});

test("a key named by a minimal and a complete query is upserted once, at complete, and never flips (kvl7.8)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const world = { [fx.key]: fx, "B-2": mkIssue("B-2", { updated: "2026-12-15T10:00:00.000+0000" }) };
  const queries = { "project = Q1": [fx.key, "B-2"], "project = Q2": [fx.key] };
  const q1 = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const q2 = { id: "q2", jql: "project = Q2", note: "n2", level: "complete" };
  const store = fakeStore({ notes: { n1: [], n2: [] } });
  const session = newSession({ timeZone: "UTC" });
  await round(jiraOver(queries, world), store, [q1, q2], { session });
  const ups = store.upserted.filter((u) => u.key === fx.key);
  assert.equal(ups.length, 1, "one upsert for the key, from the complete query only");
  assert.ok(ups[0].own.parts.description && ups[0].own.parts.comments, "stamped complete");
  assert.ok(ups[0].rendered.descriptionMd && ups[0].rendered.commentsMd, "rendered both parts");
  assert.deepEqual(store.upserted.find((u) => u.key === "B-2")?.own.parts, {}, "a key only the minimal query names stays minimal");
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), [fx.key, "B-2"]);
  assert.deepEqual(store.notes.get("n2")?.map((l) => l.key), [fx.key]);

  const stamp = JSON.stringify(store.rows.get(fx.key));
  const writes = store.upserted.length;
  const rendered = store.renderedSeen.length;
  await round(jiraOver(queries, world), store, [q1, q2], { session });
  assert.equal(store.upserted.length, writes, "a second round with no Jira change writes no ticket");
  assert.equal(store.renderedSeen.length, rendered, "and renders no body");
  assert.equal(JSON.stringify(store.rows.get(fx.key)), stamp, "the stamp does not flip");
});

test("a key whose row lacks the comments part while its level is complete is fetched by key and upserted complete (kvl7.8)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const jira = jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: fx }, (jql) => (isBatch(jql) ? { issues: [] } : undefined));
  const store = fakeStore({ notes: { n1: [] }, tickets: [{ key: fx.key, hash: "old", parts: { description: "dd" } }] });
  await round(jira, store, [{ ...target1, level: "complete" }]);
  const byKey = jira.calls.find((c) => c.jql === `key in (${fx.key})`);
  assert.ok(byKey?.fields.includes("comment"), "fetched with the complete fields");
  assert.equal(store.upserted.length, 1);
  assert.ok(store.upserted[0].own.parts.comments, "upserted at complete");
});

test("a failed higher-level membership never downgrades a stamp (F4)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const changed = { ...fx, fields: { ...fx.fields, status: { name: "Done" } } };
  const q1 = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const q2 = { id: "q2", jql: "project = Q2", note: "n2", level: "complete" };
  const jira = jiraOver({ "project = Q1": [fx.key] }, { [fx.key]: changed }, (jql, fields) => { if (isMembership(jql, fields) && jql.includes("project = Q2")) throw jiraErr("bad-request"); return undefined; });
  const store = fakeStore({ notes: { n1: [], n2: [] }, tickets: [rowOf(fx, "complete")] });
  const res = await round(jira, store, [q1, q2]);
  assert.ok(res.errors?.length, "the failed membership is reported");
  assert.ok(store.upserted.length >= 1 && store.upserted.every((u) => u.key === fx.key && u.own.parts.comments), "every upsert of the key is at complete, none at minimal");
  assert.equal(store.writes.results, 1, "the failed query writes no region");
});

test("a key the minimal batch skips for its higher level is upserted by key in the same round when the complete batch omits it (F7)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const q1 = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const q2 = { id: "q2", jql: "project = Q2", note: "n2", level: "complete" };
  const jira = jiraOver({ "project = Q1": [fx.key], "project = Q2": [fx.key] }, { [fx.key]: fx }, (jql) => (isBatch(jql) && jql.includes("project = Q2") ? { issues: [] } : undefined));
  const store = fakeStore({ notes: { n1: [], n2: [] } });
  await round(jira, store, [q1, q2]);
  assert.equal(store.upserted.length, 1, "no minimal upsert, one complete upsert");
  assert.ok(store.upserted[0].own.parts.comments);
  assert.ok(jira.calls.some((c) => c.jql === `key in (${fx.key})` && c.fields.includes("comment")), "step 3 fetched it at complete");
});

test("a ticket store that cannot be read holds the links watermark back, so a stored key's update is fetched later (kvl7.8)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  store.tickets.rows = async () => { throw new Error("store unreadable"); };
  const res = await refresh({ jira: fakeJira({ respond: () => ({ issues: [mkIssue("A-1")] }) }), store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.ok(res.errors?.some((e) => /store unreadable/.test(String(/** @type {any} */ (e)?.message))), "the unreadable store is reported");
  assert.equal(await store.state.getWatermark("links"), null, "the stored keys were not asked, so the watermark holds");
});

test("a key a step-3 chunk did not return holds the query's watermark back (kvl7.8)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const world = { [fx.key]: fx, "B-2": mkIssue("B-2", { updated: "2026-12-15T10:00:00.000+0000" }) };
  const q1 = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const q2 = { id: "q2", jql: "project = Q2", note: "n2", level: "complete" };
  const jira = jiraOver({ "project = Q1": [fx.key, "B-2"], "project = Q2": [fx.key] }, world, (jql) => {
    if (isBatch(jql) && jql.includes("project = Q2")) return { issues: [] }; // the complete batch omits the key
    if (jql.startsWith("key in (") && jql.includes(fx.key)) throw jiraErr("bad-request"); // the step-3 chunk is refused
    return undefined;
  });
  const store = fakeStore({ notes: { n1: [], n2: [] } });
  await round(jira, store, [q1, q2]);
  assert.equal(store.upserted.filter((u) => u.key === fx.key).length, 0, "the key was never written");
  const wm = (await store.state.getWatermark("q1"))?.wm ?? null;
  assert.ok(wm == null || wm < parseJiraTime(fx.fields.updated), `q1 watermark ${wm} must stay below the unwritten key's update`);
});

test("a gone note reports and the round goes on; a note switch refetches from the epoch (kvl7.8)", async () => {
  const world = { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2") };
  const jira = jiraOver({ "project = PROJ": ["A-1"], "project = OTHER": ["B-2"] }, world);
  const store = fakeStore({ notes: { n1: [] } }); // n2 does not exist
  const res = await round(jira, store, [target1, target2]);
  assert.equal(res.errors?.length, 1);
  assert.match(String(/** @type {any} */ (res.errors?.[0])?.message), /target "t2".*no longer exists/);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"]);
  assert.equal(store.writes.upserts, 2, "both queries still upserted their tickets");
});

test("the daily round sweeps no target and still asks the link keys unfiltered (kvl7.8, F7)", async () => {
  const world = { "A-1": mkIssue("A-1"), "Z-9": mkIssue("Z-9") };
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, world);
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "Z-9", title: "Z-9 x" }], state: { reconciled: T0 - 86_400_000 } });
  await round(jira, store, [target1], { reconcile: true });
  assert.equal(jira.calls.filter((c) => isMembership(c.jql, c.fields)).length, 1, "the membership of step 0 is the only key-only target query");
  assert.ok(jira.calls.some((c) => c.jql === "key in (Z-9)"), "the link query carries no updated filter in the daily round");
  assert.equal(await store.state.getReconciled(), T0);
});

test("a stored key no query and no link names is fetched with the updated filter at its stamp level (hidden-store refresh)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const seeded = { ...rowOf(fx, "extended"), hash: "old" };
  const changed = { ...fx, fields: { ...fx.fields, status: { name: "Done" } } };
  const run = async (/** @type {any[]} */ reply, reconcile = false) => {
    const jira = fakeJira({ respond: (jql) => (jql.includes("key in (") ? { issues: reply } : { issues: [] }) });
    const store = fakeStore({ tickets: [seeded], state: { reconciled: T0 - 86_400_000, watermarks: linkWm(T0 - 3_600_000) } });
    await round(jira, store, [], { reconcile });
    return { jira, store, chunk: jira.calls.find((c) => c.jql.includes("key in (")) };
  };
  const reported = await run([changed]);
  assert.ok(reported.chunk?.jql.includes(`key in (${fx.key})`) && reported.chunk.jql.includes("updated >="), String(reported.chunk?.jql));
  assert.ok(reported.chunk?.fields.includes("description") && !reported.chunk.fields.includes("comment"), "the fields of its extended stamp");
  assert.equal(reported.store.upserted.length, 1);
  assert.ok(reported.store.upserted[0].own.parts.description && !reported.store.upserted[0].own.parts.comments, "upserted at its stamp level");
  const silent = await run([]);
  assert.ok(silent.chunk?.jql.includes("updated >="));
  assert.equal(silent.store.upserted.length, 0, "Jira did not report it: no body write");
  const daily = await run([], true);
  assert.ok(daily.chunk?.jql.includes("updated >="), "the daily round keeps the filter for a key with no link entry");
});

test("a stored key with a link entry is asked once, at its stamp level, and the daily round leaves that chunk unfiltered", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const jira = fakeJira({ respond: (jql) => (jql.includes("key in (") ? { issues: [fx] } : { issues: [] }) });
  const store = fakeStore({ tickets: [{ ...rowOf(fx, "complete"), hash: "old" }], links: [{ line: "L1", page: "P1", key: fx.key, title: "old" }], state: { reconciled: T0 - 86_400_000, watermarks: linkWm(T0 - 3_600_000) } });
  await round(jira, store, [], { reconcile: true });
  const chunks = jira.calls.filter((c) => c.jql.includes("key in ("));
  assert.equal(chunks.length, 1, "one chunk for a key that is both stored and linked");
  assert.ok(!chunks[0].jql.includes("updated >="), "a link key keeps the unfiltered daily query");
  assert.ok(chunks[0].fields.includes("comment"), "at the stamp level");
  assert.equal(store.upserted.length, 1);
  assert.match(store.links.get(`L1|${fx.key}`)?.title ?? "", /DEMOPL-4733/);
});

// ---------------------------------------------------------------- G5 efficiency

test("nothing changed costs one membership, one batch and one request per link chunk, with zero writes", async () => {
  const issue = mkIssue("A-1", { updated: UPDATED_1 });
  const world = { "A-1": issue, "Z-9": mkIssue("Z-9", { updated: UPDATED_1 }) };
  const store = fakeStore({
    notes: { n1: [] },
    tickets: [rowOf(issue, "minimal")],
    links: [{ line: "L1", page: "P1", key: "Z-9", title: "Z-9 summary of Z-9" }],
    state: { watermarks: { t1: { wm: T0 - 3_600_000, fp: null }, links: { wm: T0 - 3_600_000, fp: null } } },
  });
  const queries = { "project = PROJ": ["A-1"] };
  const session = newSession({ timeZone: "UTC" });
  // Round one re-establishes the fingerprints (the seeded null fps are stale).
  await round(jiraOver(queries, world), store, [target1], { session });
  const upsertsAfterFirst = store.writes.upserts;
  const jira2 = jiraOver(queries, world);
  const res = await round(jira2, store, [target1], { session });
  assert.equal(jira2.requestCount, 3); // membership + batch + one link chunk; me() is already cached
  assert.equal(store.writes.upserts, upsertsAfterFirst); // no new ticket write
  assert.equal(res.written, 0);
});

test("an unchanged ticket causes no write and a changed one updates its row", async () => {
  const issue = mkIssue("A-1", { updated: UPDATED_1 });
  const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(issue, "minimal")] });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }), store, [target1]);
  assert.equal(store.writes.upserts, 0);

  const changed = mkIssue("A-1", { updated: UPDATED_1, fields: { summary: "new text" } });
  const store2 = fakeStore({ notes: { n1: [] }, tickets: [rowOf(issue, "minimal")] });
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": changed }), store2, [target1]);
  assert.equal(res.written, 1);
  assert.equal(store2.rows.get("A-1")?.hash, owned("minimal", changed).hash);
});

// ---------------------------------------------------------------- error handling (step 7)

test("401 restores the previous round and halts", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
  const jira = fakeJira({ respond: () => { throw jiraErr("auth"); } });
  const res = await round(jira, store, [target1]);
  assert.equal(res.halted, "auth");
  assert.equal(await store.state.getRound(), T0 - 3_600_000);
});

test("network and invalid-reply restore the round and set a 60 s local cooldown", async () => {
  for (const kind of ["network", "invalid-reply"]) {
    const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
    const jira = fakeJira({ respond: () => { throw jiraErr(kind); } });
    const session = newSession({ timeZone: "UTC" });
    const res = await round(jira, store, [target1], { session });
    assert.equal(res.halted, undefined, kind);
    assert.equal(await store.state.getRound(), T0 - 3_600_000, kind);
    assert.equal(session.localCooldownUntil, T0 + 60_000, kind);
  }
});

test("a cancelled failure restores the round without a cooldown (F-d359c20615)", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
  const jira = fakeJira({ respond: () => { throw jiraErr("cancelled"); } });
  const session = newSession({ timeZone: "UTC" });
  await round(jira, store, [target1], { session });
  assert.equal(await store.state.getRound(), T0 - 3_600_000); // the round restores as if it never ran
  assert.equal(session.localCooldownUntil, 0); // a cleared token is not a stressed gateway
});

test("after cancel no further write: a cancelled client stops before any ticket or region write (F-ffcc3f16a2)", async () => {
  let cancelled = false;
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  // The membership query flips the signal mid-round (a Clear token or an unload), so no later step may write.
  const jira = { ...jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql, fields) => { if (isMembership(jql, fields)) cancelled = true; return undefined; }), cancelled: () => cancelled };
  const res = await round(jira, store, [target1]);
  assert.equal(res.fetched, 1); // the fetched issue counts…
  assert.equal(store.writes.upserts, 0); // …but no record is written by the old instance
  assert.equal(store.writes.results, 0);
  assert.equal(res.written, 0);
});

test("rate and server write a shared cooldown of at least 60 s honouring Retry-After", async () => {
  const run = async (/** @type {any} */ err) => {
    const store = fakeStore({ notes: { n1: [] } });
    const jira = fakeJira({ respond: () => { throw err; } });
    await round(jira, store, [target1]);
    return (await store.state.getRound()) ?? 0;
  };
  assert.equal(await run(jiraErr("rate", 120_000)), T0 - 600_000 + 120_000);
  assert.equal(await run(jiraErr("rate")), T0 - 600_000 + 60_000); // missing Retry-After clamps to 60 s
  assert.equal(await run(jiraErr("server", 5_000)), T0 - 600_000 + 60_000); // below the floor
  assert.equal(await run(jiraErr("rate", 9_999_999)), T0 - 600_000 + 600_000); // above the cap
});

test("per-target bad-request, forbidden and missing are isolated without blocking others or links", async () => {
  const store = fakeStore({ notes: { n1: [{ key: "KEEP-1" }], n2: [] }, links: [{ line: "L9", page: "P9", key: "Z-9", title: "Z-9 summary of Z-9" }] });
  const jira = jiraOver({ "project = OTHER": ["B-2"] }, { "B-2": mkIssue("B-2"), "Z-9": mkIssue("Z-9") }, (jql) => { if (jql.includes("project = PROJ")) throw jiraErr("bad-request"); return undefined; });
  const res = await round(jira, store, [target1, target2]);
  assert.equal(res.errors?.length, 1);
  assert.equal(res.written, 1); // B-2 created despite t1 failing
  assert.ok(jira.calls.some((c) => c.jql.includes("key in (Z-9)")), "the link batch still ran");
  assert.equal(store.writes.results, 1, "the failed query writes no region");
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["KEEP-1"], "a failed membership deletes no line of its note");
});

/**
 * A Jira world of `n` issues for one target over the cap, a minute apart. The membership answers
 * newest first (no ASC order), the batch oldest first, like the real service for these queries.
 * @param {any[]} all
 */
function orderedJira(all) {
  return fakeJira({
    respond: (jql) => {
      const m = /updated >= "([^"]+)"/.exec(jql);
      const since = m ? Date.parse(`${m[1].replace(" ", "T")}:00Z`) : 0;
      const keyIn = /key in \(([^)]*)\)/.exec(jql);
      const keys = keyIn ? new Set(keyIn[1].split(", ")) : null;
      const hit = all.filter((i) => (!keys || keys.has(i.key)) && Date.parse(i.fields.updated) >= since);
      return { issues: isBatch(jql) ? hit : [...hit].reverse() };
    },
  });
}

test("a target over 500 issues converges in ordered batches", async () => {
  const base = Date.parse("2026-12-01T00:00:00.000Z");
  const all = Array.from({ length: 600 }, (_, i) => mkIssue(`A-${i}`, { updated: new Date(base + i * 60_000).toISOString() }));
  const store = fakeStore({ notes: { n1: [] }, state: { watermarks: linkWm(T0 - 1000) } });
  const session = newSession({ timeZone: "UTC" });
  const jira = orderedJira(all);
  const res = await round(jira, store, [target1], { session });
  assert.ok(isMembership(jira.calls[0].jql, jira.calls[0].fields) && isBatch(jira.calls[1].jql), "the membership comes first, then the oldest-first batch");
  assert.equal((await store.state.getWatermark("t1"))?.wm, base + 499 * 60_000, "the watermark is the 500th issue's updated");
  assert.ok(res.errors?.some((e) => /later rounds/.test(String(e instanceof Error ? e.message : e))));
  await round(jira, store, [target1], { session });
  assert.equal(store.rows.size, 600, "the batches and the by-key fetch synced the rest");
});

test("500 issues inside one overlap window stall with a narrow-the-JQL message and keep the watermark", async () => {
  const all = Array.from({ length: 600 }, (_, i) => mkIssue(`A-${i}`, { updated: UPDATED_1 }));
  const wm = Date.parse(UPDATED_1);
  const store = fakeStore({ notes: { n1: [] }, state: { watermarks: linkWm(T0 - 1000) } });
  const session = newSession({ timeZone: "UTC" });
  // Round one: a null watermark counts as below the batch, so it advances to the shared updated.
  await round(orderedJira(all), store, [target1], { session });
  assert.equal((await store.state.getWatermark("t1"))?.wm, wm);
  const res = await round(orderedJira(all), store, [target1], { session });
  assert.equal(res.fetched, 500, "the capped batch was still fetched and planned");
  assert.equal((await store.state.getWatermark("t1"))?.wm, wm, "a batch not above the watermark never moves it");
  const msgs = (res.errors ?? []).map((e) => String(e instanceof Error ? e.message : e));
  assert.ok(msgs.some((m) => /narrow the JQL/.test(m)) && !msgs.some((m) => /later rounds/.test(m)), msgs.join("|"));
});

test("watermarks stay below a ticket whose write failed (50w)", async () => {
  const store = fakeStore({ notes: { n1: [] }, failUpserts: true });
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }), store, [target1]);
  const wm = (await store.state.getWatermark("t1"))?.wm;
  assert.ok(wm == null || wm < Date.parse(UPDATED_1), "the next round fetches A-1 again");
  assert.ok(res.errors?.length);
});

// ---------------------------------------------------------------- link batch rules

test("link keys a target already returned are not asked again", async () => {
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") });
  await round(jira, store, [target1]);
  assert.ok(!jira.calls.some((c) => c.jql.includes("key in (")), "A-1 came back from the target");
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 summary of A-1", "the target's issue renders the link title");
});

test("a link key no target named is asked in the link chunk", async () => {
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  const jira = jiraOver({ "project = PROJ": ["B-2"] }, { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2") });
  await round(jira, store, [target1]);
  assert.ok(jira.calls.some((c) => c.jql.includes("key in (A-1)")), "A-1 is not in any query");
});

test("a target batch asks for the template's fields, so its issues render a link title (02t)", async () => {
  const jira = fakeJira();
  await round(jira, fakeStore({ notes: { n1: [] } }), [target1], { config: { template: "%key% %summary% (%assignee%)" } });
  assert.ok(jira.calls.find((c) => isBatch(c.jql))?.fields.includes("assignee"));
});

// ---------------------------------------------------------------- link rewrites

test("a changed link is rewritten once and a user-edited title detaches the entry", async () => {
  const issue = mkIssue("A-1", { updated: UPDATED_1, fields: { summary: "fresh" } });
  const store = fakeStore({
    links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 old" }],
    editedTitles: new Map([["L1", "my own words"]]), // what the line shows now
    state: { watermarks: {} },
  });
  const jira = fakeJira({ respond: (jql) => (jql.startsWith("key in (") ? { issues: [issue] } : { issues: [] }) });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(res.written, 0);
  assert.equal(store.links.size, 0); // detached, never touched again
});

test("entries marked not-found are excluded from the batch", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" }] });
  const jira = fakeJira();
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.ok(!jira.calls.some((c) => c.jql.startsWith("key in (")));
});

test("a 400 chunk bisects and a bare-key 400 leaf marks the entry not found", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 y" }] });
  const jira = fakeJira({
    respond: bisect400("bad-request"),
  });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 x (not found)");
  assert.equal(store.links.get("L2|B-2")?.title, "B-2 y", "the aborted leaf keeps its entry as it was");
  assert.ok(res.errors?.length, "the successful bare leaf surfaces bad-request");
});

test("a 400 chunk bisects and a bare-key missing leaf marks only that entry (zvih)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 y" }] });
  const jira = fakeJira({
    respond: bisect400("missing"),
  });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 x (not found)", "the missing leaf is marked");
  assert.equal(store.links.get("L2|B-2")?.title, "B-2 y", "the aborted leaf keeps its entry as it was");
  assert.ok(res.errors?.length, "the successful bare leaf surfaces bad-request");
  assert.ok(!res.errors?.some((/** @type {any} */ e) => e.kind === "missing"), "a missing leaf does not end the round");
});

// ---------------------------------------------------------------- daily link recheck

test("reconcile restores a not-found link when the ticket is back", async () => {
  const issue = mkIssue("A-1", { fields: { summary: "back" } });
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" }], state: { reconciled: T0 - 86_400_000 } });
  const jira = fakeJira({ respond: (jql, fields) => (fields.includes("fixVersions") || jql.startsWith("key in (") ? { issues: [issue] } : { issues: [] }) });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(store.links.get("L1|A-1")?.title, `A-1 back`);
  assert.equal(res.written >= 1, true);
});

test("a 400 reconcile requery bisects to leaves: the returned key is restored, the still-missing one keeps its mark (jhk.66)", async () => {
  const back = mkIssue("B-2", { fields: { summary: "back" } });
  const store = fakeStore({
    links: [
      { line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" },
      { line: "L2", page: "P2", key: "B-2", title: "B-2 gone (not found)" },
    ],
    state: { reconciled: T0 - 86_400_000 },
  });
  const jira = fakeJira({
    respond: (jql) => {
      if (jql.startsWith("key in (")) throw jiraErr("bad-request"); // both chunks fail, so only the leaf split can rescue B-2
      if (jql === "key = A-1") throw jiraErr("bad-request"); // bare leaf 400: still missing -> leave the mark
      return { issues: [back] }; // bare B-2 exists, then renders once more with the minimal fields
    },
  });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 gone (not found)", "the still-missing key keeps its mark");
  assert.equal(store.links.get("L2|B-2")?.title, "B-2 back", "the restored key loses its mark");
  assert.ok(res.written >= 1);
});

test("a missing single-key lookup in a reconcile marks that key and the round continues (zvih)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "GONE-2", title: "GONE-2 y" }] });
  const session = newSession({ timeZone: "UTC" });
  await refresh({ jira: fakeJira({ respond: () => ({ issues: [mkIssue("A-1"), mkIssue("GONE-2")] }) }), store, config: cfg(), session, now: fixedNow(), reconcile: false });
  // round two: the requery omits GONE-2 and answers a foreign key (NEW-3), so GONE-2 is asked alone, which is missing
  const jira = fakeJira({
    respond: (jql) => {
      if (jql === "key = GONE-2") throw jiraErr("missing");
      return { issues: jql.includes("key in (A-1, GONE-2)") ? [mkIssue("A-1"), mkIssue("NEW-3")] : [] };
    },
  });
  const res = await refresh({ jira, store, config: cfg(), session, now: fixedNow(), reconcile: true });
  assert.ok(store.links.get("L2|GONE-2")?.title.endsWith(" (not found)"), "the missing key is marked");
  assert.ok(!res.errors?.some((/** @type {any} */ e) => e.kind === "missing"), "a missing single-key lookup does not end the round");
});

test("a link rewrite renders a real recorded fixture issue", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: fx.key, title: "stale title" }] });
  const jira = fakeJira({ respond: (jql) => (jql.startsWith("key in (") ? { issues: [fx] } : { issues: [] }) });
  await refresh({ jira, store, config: { ...cfg(), template: "%summary%" }, session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(store.links.get(`L1|${fx.key}`)?.title, fx.fields.summary);
});

// ---------------------------------------------------------------- lazy rendering (task 6)

test("complete-level creates render the description and the comment note from the fixture", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: fx }), store, [{ ...target1, level: "complete" }]);
  assert.equal(store.renderedSeen.length, 1);
  const rendered = store.renderedSeen[0];
  assert.ok(typeof rendered?.descriptionMd === "string" && rendered.descriptionMd.length > 0, "the fixture description converts");
  assert.ok(typeof rendered?.commentsMd === "string" && rendered.commentsMd.startsWith("###"), "the fixture comments render newest-first");
});

test("extended renders the description but no comment note; minimal renders neither", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const world = { [fx.key]: fx };
  const ext = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": [fx.key] }, world), ext, [{ ...target1, level: "extended" }]);
  assert.ok(ext.renderedSeen[0]?.descriptionMd);
  assert.equal(ext.renderedSeen[0]?.commentsMd, undefined);
  const min = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": [fx.key] }, world), min, [target1]);
  assert.equal(min.renderedSeen[0]?.descriptionMd, undefined);
  assert.equal(min.renderedSeen[0]?.commentsMd, undefined);
});

test("skip never triggers ADF conversion", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(fx, "complete")] });
  const res = await round(jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: fx }), store, [{ ...target1, level: "complete" }]);
  assert.equal(store.renderedSeen.length, 0);
  assert.equal(res.written, 0);
});

// ---------------------------------------------------------------- review fixes S3/S4/P3/S9/S10/S11/S21/P12

test("updating a cached key at capacity evicts no other entry (S21)", () => {
  const session = { issueCache: new Map(), notFound: expiring(NOT_FOUND_TTL_MS) };
  for (let i = 0; i < ISSUE_CACHE_MAX; i++) cacheIssue(session, `K-${i}`, { key: `K-${i}` });
  cacheIssue(session, "K-1", { key: "K-1", updated: "fresh" }); // an update of a middle key at capacity
  assert.equal(session.issueCache.size, ISSUE_CACHE_MAX);
  for (let i = 0; i < ISSUE_CACHE_MAX; i++) assert.ok(session.issueCache.has(`K-${i}`), `K-${i} survives the update`);
});

test("a links-only refresh feeds session.lastIssue for the settings preview (P12)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  const jira = fakeJira({ respond: (jql) => (jql.startsWith("key in (") ? { issues: [mkIssue("A-1")] } : { issues: [] }) });
  const session = newSession({ timeZone: "UTC" });
  await refresh({ jira, store, config: cfg(), session, now: fixedNow(), reconcile: false });
  assert.equal(/** @type {any} */ (session.lastIssue)?.key, "A-1", "the cached link issue feeds the preview even with no target writes");
});

test("an aborted bisection holds back the links watermark even when other links resolved (S4)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 y" }] });
  const jira = fakeJira({
    respond: (jql) => {
      if (jql === "key in (A-1, B-2)") throw jiraErr("bad-request"); // the pair fails
      if (jql === "key in (A-1)") return { issues: [mkIssue("A-1")] }; // the first half resolves
      if (jql === "key in (B-2)") throw jiraErr("bad-request"); // the second half fails down to its leaf
      return { issues: [] }; // the bare key = B-2 succeeds: abort and surface
    },
  });
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(await store.state.getWatermark("links"), null, "the aborted bisection left B-2 unfetched, so the watermark holds");
});

test("a throwing link rewrite holds back the links watermark and the round continues (S4/P3)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 y" }] });
  failRewrite(store, "L1");
  const jira = fakeJira({ respond: () => ({ issues: [mkIssue("A-1"), mkIssue("B-2")] }) });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(res.errors?.length, 1);
  assert.ok(String(/** @type {any} */ (res.errors?.[0])?.message ?? "").includes("segment gone"));
  assert.ok(store.links.get("L2|B-2")?.title !== "B-2 y", "the healthy link was still rewritten");
  assert.equal(await store.state.getWatermark("links"), null, "an unconfirmed rewrite holds the watermark back");
});

/**
 * Two rounds over links A-1 and GONE-2: round one returns both, which sets the links watermark and
 * jira.reconciled; round two answers with `second` and runs with `reconcile`.
 * @param {boolean} reconcile @param {any[]} second
 */
async function absentLinkRound(reconcile, second) {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "GONE-2", title: "GONE-2 y" }] });
  const session = newSession({ timeZone: "UTC" });
  await refresh({ jira: fakeJira({ respond: () => ({ issues: [mkIssue("A-1"), mkIssue("GONE-2")] }) }), store, config: cfg(), session, now: fixedNow(), reconcile: false });
  assert.ok(await store.state.getWatermark("links"));
  const jira = fakeJira({ respond: (jql) => ({ issues: jql.includes("key in (A-1, GONE-2)") ? second : [] }) });
  await refresh({ jira, store, config: cfg(), session, now: fixedNow(), reconcile });
  return { title: store.links.get("L2|GONE-2")?.title ?? "", linkJql: jira.calls.find((c) => c.jql.includes("key in (A-1"))?.jql ?? "" };
}

test("a key absent from a completed unfiltered link reply is marked not found", async () => {
  const r = await absentLinkRound(true, [mkIssue("A-1")]);
  assert.ok(r.title.endsWith(" (not found)"), r.title);
  assert.ok(!r.linkJql.includes("updated >="), r.linkJql);
});

test("a filtered link reply marks nothing; an omitted key that answers nothing alone is marked", async () => {
  const filtered = await absentLinkRound(false, [mkIssue("A-1")]);
  assert.equal(filtered.title, "GONE-2 summary of GONE-2", "an unchanged ticket is absent from a filtered reply too");
  assert.ok(filtered.linkJql.includes("updated >="));
  const moved = await absentLinkRound(true, [mkIssue("A-1"), mkIssue("NEW-3")]);
  assert.equal(moved.title, "GONE-2 summary of GONE-2 (not found)", "a foreign reply key no longer shields the chunk (9ud)");
});

test("a deferred link rewrite holds back the links watermark (S4)", async () => {
  // src/store.js rewriteAction() answers "deferred" for recent local edits and failed segment
  // writes (thymer-jira-8nb step 1, group A); fakes.js forwards that verdict. Driving it here
  // directly keeps this guard's test independent of how store.lines.rewrite behaves.
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }] });
  store.lines.rewrite = async () => "deferred";
  const jira = fakeJira({ respond: () => ({ issues: [mkIssue("A-1")] }) });
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(await store.state.getWatermark("links"), null, "a deferred rewrite was not applied, so the watermark holds");
});

test("a round whose only change is a result line reports written 1 (kvl7.26)", async () => {
  const issue = mkIssue("A-1", { updated: UPDATED_1 });
  const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(issue, "minimal")] });
  const real = store.results.write;
  store.results.write = async (/** @type {string} */ guid, /** @type {any[]} */ entries) => ({ ...(await real(guid, entries)), changed: 1 }); // the real store reports its line changes; the fake does not
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }), store, [target1]);
  assert.equal(store.writes.upserts, 0, "no ticket write");
  assert.equal(res.written, 1);
});

test("a round passes the ticket guid of each upserted key into the region entries of a target above minimal", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": ["A-1", "B-2"] }, { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2") }), store, [{ ...target1, level: "extended" }]);
  const [call] = store.resultEntries;
  assert.deepEqual(call.entries.map((e) => [e.key, e.recordGuid]), [["A-1", "g-A-1"], ["B-2", "g-B-2"]]);
});

test("a target at minimal, pinned or by the config default, passes a null record guid: its lines show no card", async () => {
  for (const [target, over] of [[target1, {}], [{ ...target1, level: "default" }, { level: "minimal" }]]) {
    const store = fakeStore({ notes: { n1: [] } });
    await round(jiraOver({ "project = PROJ": ["A-1", "B-2"] }, { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2") }), store, [target], { config: over });
    const [call] = store.resultEntries;
    assert.deepEqual(call.entries.map((e) => [e.key, e.recordGuid]), [["A-1", null], ["B-2", null]], JSON.stringify(target));
    assert.ok(store.tickets.guidOf("A-1"), "the hidden ticket record is still written");
  }
});

test("a throwing region write is recorded without ending the round; other targets and links still refresh (P3)", async () => {
  const store = fakeStore({ notes: { n1: [], n2: [] }, links: [{ line: "L9", page: "P9", key: "Z-9", title: "Z-9 x" }] });
  const real = store.results.write;
  store.results.write = async (/** @type {string} */ guid, /** @type {any[]} */ entries) => { if (guid === "n1") throw new Error("region clash"); return real(guid, entries); };
  const jira = jiraOver({ "project = PROJ": ["A-1"], "project = OTHER": ["B-2"] }, { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2"), "Z-9": mkIssue("Z-9") });
  const res = await round(jira, store, [target1, target2]);
  assert.equal(res.errors?.length, 1);
  assert.ok(String(/** @type {any} */ (res.errors?.[0])?.message ?? "").includes("clash"));
  assert.equal(res.written, 3, "both tickets and the link rewrite still ran"); // A-1 and B-2 created, Z-9 rewritten
  assert.deepEqual(store.notes.get("n2")?.map((l) => l.key), ["B-2"]);
});

test("a throwing not-found mark is recorded without ending the round (P3)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 y" }] });
  failRewrite(store, "L1");
  const jira = fakeJira({
    respond: bisect400("bad-request"), // the bare A-1 mark throws (failRewrite), so the round records it and goes on
  });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: false });
  assert.equal(res.errors?.length, 2);
  assert.ok(String(/** @type {any} */ (res.errors?.[0])?.message ?? "").includes("segment gone"));
});

test("a throwing reconcile unmark rewrite is recorded without ending the round (P3)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" }], state: { reconciled: T0 - 86_400_000 } });
  failRewrite(store, "L1");
  const jira = fakeJira({ respond: (jql, fields) => (fields.includes("summary") ? { issues: [mkIssue("A-1", { fields: { summary: "back" } })] } : { issues: [] }) });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(res.errors?.length, 1);
  assert.ok(String(/** @type {any} */ (res.errors?.[0])?.message ?? "").includes("segment gone"));
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 gone (not found)", "the mark stays until a rewrite lands");
  assert.equal(await store.state.getReconciled(), T0, "a failed write is retried tomorrow, not every round (50w)");
});

test("a rate error with Retry-After cools down gatesOpen for its full wait, not just the shared round (S11)", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
  const jira = fakeJira({ respond: () => { throw jiraErr("rate", 300_000); } });
  const session = newSession({ timeZone: "UTC" });
  await round(jira, store, [target1], { session });
  assert.equal(session.localCooldownUntil, T0 + 300_000, "the local cooldown honours Retry-After like the shared round");
  assert.equal(gatesOpen({ now: T0 + 61_000, hasToken: true, siteMismatch: false, authHalt: false, localCooldownUntil: session.localCooldownUntil }), false, "gates stay shut at 61 s");
  assert.equal(await store.state.getRound(), T0 - 600_000 + 300_000);
});

test("both cooldowns count from the failure, not from the round start", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
  let t = T0;
  const jira = fakeJira({ respond: () => { t += 40_000; throw jiraErr("rate", 300_000); } });
  const session = newSession({ timeZone: "UTC" });
  await refresh({ jira, store, config: cfg([target1]), session, now: () => t, reconcile: false });
  assert.equal(session.localCooldownUntil, T0 + 340_000);
  assert.equal(await store.state.getRound(), T0 + 40_000 - 600_000 + 300_000);
});

// ---------------------------------------------------------------- cancellation between writes (jhk.76, jhk.77)

/** A jira fake whose cancel signal the test raises from inside a store write. @param {Parameters<typeof fakeJira>[0]} opts */
function cancellable(opts) {
  const flag = { on: false };
  return { jira: { ...fakeJira(opts), cancelled: () => flag.on }, flag };
}

/** Raises the signal after the first call of `obj[name]`. @param {any} obj @param {string} name @param {{ on: boolean }} flag */
function cancelAfter(obj, name, flag) {
  const real = obj[name];
  obj[name] = async (/** @type {any[]} */ ...args) => {
    const r = await real.apply(obj, args);
    flag.on = true;
    return r;
  };
}

/** @param {any} store @param {any} jira @param {{ targets?: any[], reconcile?: boolean }} [o] */
async function cancelledRound(store, jira, { targets = [target1], reconcile = false } = {}) {
  const res = await round(jira, store, targets, { reconcile });
  const last = /** @type {any} */ (res.errors?.at(-1));
  assert.equal(last?.kind, "cancelled");
  assert.equal(await store.state.getRound(), T0 - 3_600_000);
  return res;
}
const OLD = { round: T0 - 3_600_000 };

test("a cancel during a target write ends as cancelled and restores the round (jhk.76)", async () => {
  // One issue: nothing is left to write but the region. Two: the stop fires between the two upserts.
  for (const keys of [["A-1"], ["A-1", "A-2"]]) {
    const store = fakeStore({ notes: { n1: [] }, state: { ...OLD } });
    const { jira, flag } = cancellable({ respond: () => ({ issues: keys.map((k) => mkIssue(k)) }) });
    cancelAfter(store.tickets, "upsert", flag);
    const res = await cancelledRound(store, jira);
    assert.equal(store.writes.upserts, 1);
    assert.equal(store.writes.results, 0, "a cancelled round writes no region");
    assert.equal(res.errors?.length, 1);
  }
});

test("a cancel during a by-key upsert stops the next write (jhk.77)", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { ...OLD } });
  // The batch is empty, so both keys come through step 3.
  const { jira, flag } = cancellable({ respond: (jql) => ({ issues: isBatch(jql) ? [] : [mkIssue("B-1"), mkIssue("B-2")] }) });
  cancelAfter(store.tickets, "upsert", flag);
  await cancelledRound(store, jira);
  assert.equal(store.writes.upserts, 1);
});

test("a cancel during a link rewrite stops the next rewrite (jhk.76)", async () => {
  const links = ["L1", "L2"].map((line) => ({ line, page: "P", key: "A-1", title: "A-1 x" }));
  const store = fakeStore({ links, state: { ...OLD } });
  const { jira, flag } = cancellable({ respond: () => ({ issues: [mkIssue("A-1")] }) });
  cancelAfter(store.lines, "rewrite", flag);
  await cancelledRound(store, jira, { targets: [] });
  assert.equal(store.writes.rewrites, 1);
});

test("a cancel during a not-found mark stops the next mark (jhk.77)", async () => {
  const links = ["L1", "L2"].map((line) => ({ line, page: "P", key: "A-1", title: "A-1 x" }));
  const store = fakeStore({ links, state: { ...OLD } });
  const { jira, flag } = cancellable({ respond: () => { throw jiraErr("bad-request"); } });
  cancelAfter(store.lines, "rewrite", flag);
  await cancelledRound(store, jira, { targets: [] });
  assert.equal(store.writes.rewrites, 1);
});

test("a cancel during a not-found restore stops the next restore and the day's stamp (jhk.77)", async () => {
  for (const lines of [["L1"], ["L1", "L2"]]) {
    const links = lines.map((line) => ({ line, page: "P", key: "A-1", title: "A-1 x (not found)" }));
    const store = fakeStore({ links, state: { ...OLD, reconciled: T0 - 90_000_000 } });
    const { jira, flag } = cancellable({ respond: () => ({ issues: [mkIssue("A-1")] }) });
    cancelAfter(store.lines, "rewrite", flag);
    await cancelledRound(store, jira, { targets: [], reconcile: true });
    assert.equal(store.writes.rewrites, 1);
    assert.equal(await store.state.getReconciled(), T0 - 90_000_000, "a cancelled round must not mark the day done");
  }
});

test("a link marked missing in a reconcile round is not re-queried in the same round (thymer-jira-22s.10)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "AB-1", title: "AB-1 T" }], state: { reconciled: T0 - 86_400_000 } });
  const jira = fakeJira();
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(jira.calls.filter((c) => c.jql.includes("key in (AB-1)")).length, 1);
  assert.equal(store.links.get("L1|AB-1")?.title, "AB-1 T (not found)");
});

test("a watermark never moves backwards (thymer-jira-22s.7)", async () => {
  const at = (/** @type {string} */ hhmm) => `2026-12-15T${hhmm}:00.000+0000`;
  const wm = Date.parse(at("10:05"));
  const store = fakeStore({
    notes: { n1: [] },
    links: [{ line: "L1", page: "P1", key: "AB-1", title: "AB-1 summary of AB-1" }],
    state: { reconciled: T0, watermarks: {
      t1: { wm, fp: JSON.stringify({ jql: target1.jql, level: target1.level, note: target1.note, template: TEMPLATE, site: SITE }) },
      links: { wm, fp: JSON.stringify({ template: TEMPLATE, site: SITE }) },
    } },
  });
  const jira = fakeJira({ respond: (jql) => ({ issues: [mkIssue(jql.includes("key in") ? "AB-1" : "PROJ-1", { updated: at("10:04") })] }) });
  await round(jira, store, [target1]);
  assert.ok(jira.calls.some((c) => c.jql.includes("key in (AB-1)")), "the link batch ran");
  assert.equal((await store.state.getWatermark("t1"))?.wm, wm);
  assert.equal((await store.state.getWatermark("links"))?.wm, wm);
});

test("a moved ticket updates the link under its old key; a gone one is marked (9ud)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 old" }, { line: "L2", page: "P2", key: "C-3", title: "C-3 x" }] });
  const moved = mkIssue("B-9");
  const jira = fakeJira({ respond: (jql) => (jql === "key = C-3" ? { issues: [] } : { issues: [moved] }) });
  await refresh({ jira, store, config: cfg(), session: newSession(), now: fixedNow() });
  assert.equal(store.links.get("L1|A-1")?.title, "B-9 summary of B-9");
  assert.equal(store.links.get("L2|C-3")?.title, "C-3 x (not found)");
});

test("a target with no changed issue reads the rows once, for the hidden-store refresh of the link round (7u3)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  const real = store.tickets.rows;
  let reads = 0;
  store.tickets.rows = async () => { reads++; return real(); };
  await refresh({ jira: fakeJira(), store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.equal(reads, 1);
});

test("a marked link whose ticket moved recovers on the daily round (9ud)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" }], state: { reconciled: T0 - 86_400_000 } });
  const jira = fakeJira({ respond: () => ({ issues: [mkIssue("B-9")] }) });
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(store.links.get("L1|A-1")?.title, "B-9 summary of B-9");
});

test("a target search offers the session's completed comments for an unchanged issue (p1k)", async () => {
  const comment = { total: 25, comments: [{ id: "1" }] };
  const session = newSession({ timeZone: "UTC" });
  cacheIssue(session, "A-1", mkIssue("A-1", { fields: { comment } }));
  /** @type {any} */ let opts;
  const jira = fakeJira();
  jira.search = /** @type {any} */ (async function* (/** @type {string} */ _j, /** @type {string[]} */ _f, /** @type {any} */ o) { if (o) opts ??= o; });
  await refresh({ jira, store: fakeStore({ notes: { n1: [] } }), config: cfg([{ ...target1, level: "complete" }]), session, now: fixedNow() });
  assert.equal(opts.max, 500);
  assert.equal(opts.known(mkIssue("A-1", { fields: { comment: { total: 25 } } })), comment);
  assert.equal(opts.known(mkIssue("A-1", { updated: "2026-12-02T10:00:00.000+0000", fields: { comment: { total: 25 } } })), undefined);
});

test("a rate limit in the link phase keeps the target work (96d)", async () => {
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "Z-9", title: "Z-9 x" }] });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql) => { if (jql.includes("key in")) throw jiraErr("rate"); return undefined; });
  await refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.ok(store.rows.has("A-1"), "the record was written");
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"], "and its region");
  assert.equal((await store.state.getWatermark("t1"))?.wm, Date.parse(UPDATED_1));
});

test("an empty first query stores no clock-based watermark (gz1)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  await refresh({ jira: fakeJira(), store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.equal(await store.state.getWatermark("t1"), null);
});

test("one failing ticket write does not block the rest of the target (50w)", async () => {
  const u = (/** @type {number} */ h) => `2026-12-01T1${h}:00:00.000+0000`;
  const world = { "A-1": mkIssue("A-1", { updated: u(1) }), "A-2": mkIssue("A-2", { updated: u(2) }), "A-3": mkIssue("A-3", { updated: u(3) }) };
  const store = fakeStore({ notes: { n1: [] }, failUpserts: ["A-2"] });
  const res = await round(jiraOver({ "project = PROJ": ["A-1", "A-2", "A-3"] }, world), store, [target1]);
  assert.deepEqual([...store.rows.keys()].sort(), ["A-1", "A-3"]);
  assert.match(String(res.errors?.at(-1)), /A-2/);
  assert.equal(store.upserted.filter((x) => x.key === "A-2").length, 0);
  const wm = (await store.state.getWatermark("t1"))?.wm;
  assert.ok(wm != null && wm < Date.parse(u(2)) && wm >= Date.parse(u(1)), `watermark ${wm} stays below the failed issue`);
});

test("a store that refuses every ticket write stops after a few tries, and no key is retried by key (50w)", async () => {
  const keys = ["C-1", "C-2", "C-3", "C-4", "C-5"];
  const store = fakeStore({ notes: { n1: [] }, failUpserts: true });
  const jira = jiraOver({ "project = PROJ": keys }, Object.fromEntries(keys.map((k) => [k, mkIssue(k)])));
  const res = await round(jira, store, [target1]);
  assert.equal(res.errors?.filter((e) => /write C-/.test(String(e))).length, 3);
  assert.ok(!jira.calls.some((c) => c.jql.includes("key in (")), "a key whose write failed is not fetched again in the same round");
});

test("a store that refuses every by-key write asks Jira for no further chunk (r1y)", async () => {
  const keys = Array.from({ length: 300 }, (_, i) => `C-${i}`);
  const world = Object.fromEntries(keys.map((k) => [k, mkIssue(k)]));
  const store = fakeStore({ notes: { n1: [] }, failUpserts: true });
  const jira = jiraOver({ "project = PROJ": keys }, world, (jql) => (isBatch(jql) ? { issues: [] } : undefined));
  await round(jira, store, [target1]);
  assert.equal(jira.calls.filter((c) => c.jql.startsWith("key in")).length, 1, "the second 256-key chunk is never asked");
});

test("a long round renews its lock, and a failure never overwrites another round's lock (8oo)", async () => {
  let t = T0;
  const store = fakeStore({ notes: { n1: [] } });
  const real = store.tickets.upsert;
  store.tickets.upsert = async (/** @type {any[]} */ ...a) => { t += 61_000; return real(.../** @type {[any, any, any]} */ (a)); };
  const jira = jiraOver({ "project = PROJ": ["A-1", "A-2"] }, { "A-1": mkIssue("A-1"), "A-2": mkIssue("A-2") });
  await refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: () => t });
  assert.ok((await store.state.getRound() ?? 0) > T0, "the lock moved with the round");
  const other = fakeStore({ notes: { n1: [] } });
  const jira2 = fakeJira({ respond: () => { other.state.setRound(T0 + 5); throw jiraErr("network"); } });
  await refresh({ jira: jira2, store: other, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.equal(await other.state.getRound(), T0 + 5, "another device's lock stays");
});

test("a round whose lock another device took writes nothing more and reports it (p8d)", async () => {
  let t = T0;
  const store = fakeStore({ notes: { n1: [] } });
  const real = store.tickets.upsert;
  let upserts = 0;
  store.tickets.upsert = async (/** @type {any[]} */ ...a) => { upserts++; t += 61_000; await store.state.setRound(T0 + 5); return real(.../** @type {[any, any, any]} */ (a)); };
  const jira = jiraOver({ "project = PROJ": ["A-1", "A-2"] }, { "A-1": mkIssue("A-1"), "A-2": mkIssue("A-2") });
  const res = await refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: () => t });
  assert.equal(upserts, 1, "no write after another device took the lock");
  assert.equal(store.writes.results, 0, "nor a region");
  assert.equal(res.halted, undefined);
  assert.match(String(/** @type {any} */ (res.errors?.[0])?.message), /another device took the refresh round/);
  assert.equal(await store.state.getRound(), T0 + 5, "its lock stays");
});

test("links are asked in chunks of 500 (q3u)", async () => {
  const links = Array.from({ length: 600 }, (_, i) => ({ line: `L${i}`, page: "P", key: `K-${i}`, title: `K-${i} x` }));
  const jira = fakeJira({ respond: (jql) => ({ issues: (jql.match(/K-\d+/g) ?? []).map((k) => mkIssue(k)) }) });
  await refresh({ jira, store: fakeStore({ links }), config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.equal(jira.calls.filter((c) => c.jql.includes("key in")).length, 2);
});

test("a round that cannot write its lock sends nothing (kr0)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  store.state.setRound = async () => false;
  const jira = fakeJira({ respond: () => ({ issues: [] }) });
  await assert.rejects(refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() }), /lock/);
  assert.equal(jira.calls.length, 0);
});

test("a failed rewrite of a recovered link does not hold back the day (50w)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 gone (not found)" }], state: { reconciled: T0 - 86_400_000 } });
  failRewrite(store, "L1");
  await refresh({ jira: fakeJira({ respond: () => ({ issues: [mkIssue("A-1")] }) }), store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(await store.state.getReconciled(), T0);
});

// ---------------------------------------------------------------- step 3 for other callers (kvl7.14)

test("upsertKeys fetches keys at a level in chunks and upserts them through the one shared helper (kvl7.8)", async () => {
  const keys = Array.from({ length: 300 }, (_, i) => `K-${i}`);
  const world = Object.fromEntries(keys.map((k) => [k, mkIssue(k)]));
  const store = fakeStore({ notes: { n1: [] } });
  const jira = jiraOver({ "project = PROJ": keys }, world, (jql) => (isBatch(jql) ? { issues: [] } : undefined));
  const res = await round(jira, store, [{ ...target1, level: "complete" }]);
  const asked = jira.calls.filter((c) => c.jql.startsWith("key in ("));
  assert.equal(asked.length, 2, "256 keys per chunk");
  assert.ok(asked.every((c) => c.fields.includes("comment") && !c.jql.includes("updated >=")));
  assert.equal(store.writes.upserts, 300);
  assert.ok(store.upserted.every((u) => u.own.parts.comments), "every upsert at the asked level");
  assert.equal(res.errors, undefined);
});

const nowDeps = (/** @type {any} */ jira, /** @type {any} */ store) => ({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow() });

test("upsertNow upserts one key at the given level and holds the lock only while it runs (kvl7.14)", async () => {
  const store = fakeStore({ state: { round: T0 - 3_600_000 } });
  /** @type {Array<number | null>} */ const during = [];
  const upsert = store.tickets.upsert;
  store.tickets.upsert = async (/** @type {any[]} */ ...a) => { during.push(await store.state.getRound()); return /** @type {any} */ (upsert)(...a); };
  const jira = jiraOver({}, { "A-1": mkIssue("A-1") });
  const res = /** @type {any} */ (await upsertNow(nowDeps(jira, store), ["A-1"], "complete"));
  assert.deepEqual([...res.fetched.keys()], ["A-1"]);
  assert.equal(store.writes.upserts, 1);
  assert.ok(store.upserted[0].own.parts.comments, "at the asked level");
  assert.ok(jira.calls[0].fields.includes("comment"));
  assert.deepEqual(during, [T0], "the lock is held during the upsert");
  assert.equal(await store.state.getRound(), T0 - 3_600_000, "the previous round is back");
});

test("upsertNow with no previous round leaves one that is already old (kvl7.14)", async () => {
  const store = fakeStore();
  await upsertNow(nowDeps(jiraOver({}, { "A-1": mkIssue("A-1") }), store), ["A-1"], "minimal");
  assert.equal(await store.state.getRound(), T0 - 600_000);
});

test("upsertNow returns the halted outcome of an auth failure and restores the round (kvl7.14)", async () => {
  const store = fakeStore({ state: { round: T0 - 3_600_000 } });
  const jira = fakeJira({ respond: () => { throw jiraErr("auth"); } });
  const res = /** @type {any} */ (await upsertNow(nowDeps(jira, store), ["A-1"], "minimal"));
  assert.equal(res.halted, "auth");
  assert.equal(store.writes.upserts, 0);
  assert.equal(await store.state.getRound(), T0 - 3_600_000);
});

// ---------------------------------------------------------------- the daily orphan pass (kvl7.9)

const DAILY = { reconciled: T0 - 86_400_000 };
const worldA1 = { "A-1": mkIssue("A-1") };

test("the daily round runs the orphan pass once, with the region keys, the target upserts and the cap (kvl7.9)", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { ...DAILY } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, worldA1), store, [target1], { reconcile: true });
  assert.equal(store.orphanCalls.length, 1);
  const [call] = store.orphanCalls;
  assert.deepEqual([...call.regionKeys], ["A-1"]);
  assert.deepEqual([...call.skip], ["A-1"], "the key a query upserted this round");
  assert.equal(call.max, 10);
  assert.equal(call.owned, true);
});

test("a manual or hourly round and the baselining first round run no orphan pass (kvl7.9)", async () => {
  const hourly = fakeStore({ notes: { n1: [] }, state: { ...DAILY } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, worldA1), hourly, [target1]);
  assert.equal(hourly.orphanCalls.length, 0);
  const first = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, worldA1), first, [target1], { reconcile: true });
  assert.equal(first.orphanCalls.length, 0, "round 1 only baselines the day");
});

test("a failed region write, a failed membership, an unreadable ticket store and a lost lock each run no pass (kvl7.9)", async () => {
  const world = jiraOver({ "project = PROJ": ["A-1"] }, worldA1);
  const writeFails = fakeStore({ notes: { n1: [] }, state: { ...DAILY } });
  writeFails.results.write = async () => { throw new Error("region write failed"); };
  await round(world, writeFails, [target1], { reconcile: true });
  assert.equal(writeFails.orphanCalls.length, 0, "a region read that threw");

  const memberFails = fakeStore({ notes: { n1: [] }, state: { ...DAILY } });
  await round(jiraOver({}, {}, (jql, fields) => { if (isMembership(jql, fields)) throw jiraErr("bad-request"); return undefined; }), memberFails, [target1], { reconcile: true });
  assert.equal(memberFails.orphanCalls.length, 0, "a target whose membership was not read");

  const unreadable = fakeStore({ state: { ...DAILY } });
  unreadable.tickets.rows = async () => { throw new Error("rows failed"); }; // linkAborted
  await round(fakeJira(), unreadable, [], { reconcile: true });
  assert.equal(unreadable.orphanCalls.length, 0, "linkAborted");

  const lockLost = fakeStore({ notes: { n1: [] }, state: { ...DAILY } });
  const realSet = lockLost.state.setReconciled;
  lockLost.state.setReconciled = async (/** @type {number} */ ms) => { await lockLost.state.setRound(T0 + 5); return realSet(ms); };
  await round(world, lockLost, [target1], { reconcile: true });
  assert.equal(lockLost.orphanCalls.length, 0, "another device took the round lock");
});

test("a cancel raised before the pass ends the round and runs no pass (kvl7.9)", async () => {
  const store = fakeStore({ state: { ...OLD, ...DAILY } });
  const { jira, flag } = cancellable({ respond: () => ({ issues: [] }) });
  cancelAfter(store.state, "setReconciled", flag);
  await cancelledRound(store, jira, { targets: [], reconcile: true });
  assert.equal(store.orphanCalls.length, 0);
});

test("a gone result note leaves its keys unprotected but the pass still runs (F3, kvl7.9)", async () => {
  const gone = fakeStore({ state: { ...DAILY } });
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, worldA1), gone, [target1], { reconcile: true });
  assert.match(String(/** @type {any} */ (res.errors?.[0])?.message), /no longer exists/);
  assert.equal(gone.orphanCalls.length, 1);
  assert.deepEqual([...gone.orphanCalls[0].regionKeys], []);
});

test("a key upserted only by the hidden-store refresh is no round upsert and protects nothing (kvl7.9)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ tickets: [{ ...rowOf(fx, "extended"), hash: "old" }], state: { ...DAILY, watermarks: linkWm(T0 - 3_600_000) } });
  const jira = fakeJira({ respond: (jql) => (jql.includes("key in (") ? { issues: [fx] } : { issues: [] }) });
  await round(jira, store, [], { reconcile: true });
  assert.equal(store.upserted.length, 1, "the refresh rewrote the stored ticket");
  assert.equal(store.orphanCalls.length, 1);
  assert.equal(store.orphanCalls[0].skip.has(fx.key), false);
});

// ---------------------------------------------------------------- pinned level (kvl7.21)

const pinLink = (/** @type {string} */ key, /** @type {Record<string, any>} */ over = {}) => ({ line: "L1", page: "P1", key, title: `${key} t`, ...over });

test("a key pinned complete and named only by a minimal query is upserted at complete, and a second round writes nothing (kvl7.21)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ notes: { n1: [] }, links: [pinLink(fx.key, { level: "complete" })] });
  const session = newSession({ timeZone: "UTC" });
  const jira = () => jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: fx });
  await round(jira(), store, [target1], { session });
  const ups = store.upserted.filter((u) => u.key === fx.key);
  assert.equal(ups.length, 1, "one upsert");
  assert.ok(ups[0].rendered.descriptionMd && ups[0].rendered.commentsMd, "rendered at complete");
  const writes = store.upserted.length;
  const rendered = store.renderedSeen.length;
  await round(jira(), store, [target1], { session });
  assert.equal(store.upserted.length, writes, "no body write in the second round");
  assert.equal(store.renderedSeen.length, rendered, "and no body rendered");
});

test("a stored key at stamp minimal with a new complete pin and no query goes to step 3 at complete (kvl7.21)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ tickets: [rowOf(fx, "minimal")], links: [pinLink(fx.key, { level: "complete" })] });
  const jira = jiraOver({}, { [fx.key]: fx });
  await round(jira, store, []);
  assert.ok(jira.calls.some((c) => c.jql === `key in (${fx.key})` && c.fields.includes("comment")), "fetched by key with the complete fields");
  assert.ok(store.upserted.at(-1)?.own.parts.comments, "upserted at complete");
});

test("after the pinned line's entry is gone, a minimal query renders the key at minimal (kvl7.21)", async () => {
  const world = { "A-1": mkIssue("A-1", { updated: "2026-12-14T10:00:00.000+0000" }) };
  const store = fakeStore({ notes: { n1: [] }, links: [pinLink("A-1", { level: "complete" })] });
  const session = newSession({ timeZone: "UTC" });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [target1], { session });
  store.links.clear(); // the pinned line was deleted: its entry and with it the pin are gone
  world["A-1"] = mkIssue("A-1", { updated: "2026-12-15T11:00:00.000+0000", fields: { summary: "changed" } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [target1], { session });
  assert.deepEqual(store.upserted.at(-1)?.own.parts, {}, "rendered at minimal, no pin");
});

test("an off entry keeps its pin: a retitled !jira K complete line still renders K at complete (F21-1, kvl7.21)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ notes: { n1: [] }, links: [pinLink(fx.key, { level: "complete", off: true })] });
  await round(jiraOver({ "project = PROJ": [fx.key] }, { [fx.key]: fx }), store, [target1]);
  const ups = store.upserted.filter((u) => u.key === fx.key);
  assert.equal(ups.length, 1);
  assert.ok(ups[0].own.parts.description && ups[0].own.parts.comments, "complete, though index() drops the entry");
});

test("the hidden-store refresh keeps a stored key at its stamp level without a query or a pin (F22-3, kvl7.21)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const changed = { ...fx, fields: { ...fx.fields, status: { name: "Done" } } };
  const store = fakeStore({ tickets: [{ ...rowOf(fx, "complete"), hash: "old" }], links: [pinLink(fx.key)], state: { watermarks: linkWm(T0 - 3_600_000) } });
  const jira = jiraOver({}, { [fx.key]: changed });
  await round(jira, store, []);
  assert.ok(jira.calls.some((c) => c.jql.includes(`key in (${fx.key})`) && c.fields.includes("comment")), "asked at complete");
  assert.ok(store.upserted.at(-1)?.own.parts.comments, "no downgrade");
});

test("a key pinned complete whose only link entry is marked not found, with no row, makes no by-key request in an hourly round; an unmarked entry is fetched at complete (kvl7.28)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const marked = fakeStore({ links: [pinLink(fx.key, { level: "complete", title: `${fx.key} t${NOT_FOUND}` })] });
  const jiraMarked = jiraOver({}, { [fx.key]: fx });
  await round(jiraMarked, marked, []);
  assert.deepEqual(jiraMarked.calls.filter((c) => c.jql.includes("key in (")), [], "no by-key request");
  assert.equal(marked.links.size, 1, "the pin's entry stays");
  const live = fakeStore({ links: [pinLink(fx.key, { level: "complete" })] });
  const jiraLive = jiraOver({}, { [fx.key]: fx });
  await round(jiraLive, live, []);
  assert.ok(jiraLive.calls.some((c) => c.jql === `key in (${fx.key})` && c.fields.includes("comment")), "fetched at complete");
});

// ---------------------------------------------------------------- editable fields per level (kvl7.22)

test("after a field is added to minimal, a round fetches every stored ticket by key without the updated filter and rewrites its fields part; a second round fetches none unfiltered (kvl7.22)", async () => {
  const a = mkIssue("A-1", { updated: UPDATED_1, fields: { labels: ["x"] } });
  const b = mkIssue("B-2", { updated: UPDATED_1, fields: { labels: [] } });
  const store = fakeStore({ tickets: [rowOf(a, "minimal"), rowOf(b, "minimal")], state: { watermarks: linkWm(T0 - 3_600_000) } });
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }, { id: "labels", name: "Labels" }], extended: [{ id: "priority", name: "Priority" }, { id: "assignee", name: "Assignee" }, { id: "description", name: "Description" }], complete: [{ id: "comment", name: "Comments" }] };
  const world = { "A-1": a, "B-2": b };
  const session = newSession({ timeZone: "UTC" });
  const jira1 = jiraOver({}, world);
  await round(jira1, store, [], { session, config: { fields } });
  const asked = jira1.calls.filter((c) => c.jql.includes("key in ("));
  assert.ok(asked.length >= 1 && asked.every((c) => !c.jql.includes("updated >=")), "every stale key is fetched by key without the updated filter");
  assert.ok(asked.every((c) => c.fields.includes("labels")), "with the new field");
  assert.deepEqual(store.upserted.map((u) => u.key).sort(), ["A-1", "B-2"]);
  assert.match(store.upserted.find((u) => u.key === "A-1")?.rendered.fieldsMd, /^Status: To Do\n\nLabels: x$/);
  const upsertsAfterFirst = store.upserted.length;
  const jira2 = jiraOver({}, world);
  await round(jira2, store, [], { session, config: { fields } });
  assert.ok(jira2.calls.filter((c) => c.jql.includes("key in (")).every((c) => c.jql.includes("updated >=")), "a second round fetches none unfiltered");
  assert.equal(store.upserted.length, upsertsAfterFirst, "and writes none");
});

test("an unpinned embed (no query, no pin) at complete keeps its level across a round: no refetch, no downgrade (F22-3, kvl7.22)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ tickets: [rowOf(fx, "complete")], links: [pinLink(fx.key)], state: { watermarks: linkWm(T0 - 3_600_000) } });
  const jira = jiraOver({}, { [fx.key]: fx });
  await round(jira, store, []);
  const asked = jira.calls.filter((c) => c.jql.includes("key in ("));
  assert.ok(asked.length >= 1 && asked.every((c) => c.jql.includes("updated >=") && c.fields.includes("comment")), "asked at complete and filtered: not stale");
  assert.equal(store.upserted.length, 0, "no refetch write and no downgrade");
  assert.equal(store.rows.get(fx.key)?.level, "complete");
});

test("step 3 reads row.level: a minimal row of a membership key is fetched at complete, a complete row is not (kvl7.22, stampLevel replaced)", async () => {
  const loaded = loadFixture("DEMOPL-4733");
  const fx = { ...loaded, fields: { ...loaded.fields, updated: UPDATED_1 } }; // older than the watermark: the batch skips it, so only step 3 can fetch it
  const run = async (/** @type {string} */ level, /** @type {string} */ asked = "complete") => {
    const q = { id: "q1", jql: "project = Q1", note: "n1", level: asked };
    const fp = JSON.stringify({ jql: q.jql, level: q.level, note: q.note, template: TEMPLATE, site: SITE });
    const store = fakeStore({ notes: { n1: [{ key: fx.key }] }, tickets: [rowOf(fx, level)], state: { watermarks: { q1: { wm: T0 - 3_600_000, fp }, ...linkWm(T0 - 3_600_000) } } });
    const jira = jiraOver({ "project = Q1": [fx.key] }, { [fx.key]: fx });
    await round(jira, store, [q]);
    return { store, byKey: jira.calls.filter((c) => c.jql === `key in (${fx.key})`) };
  };
  const low = await run("minimal");
  assert.equal(low.byKey.length, 1, "refetched by key");
  assert.ok(low.byKey[0].fields.includes("comment"), "at complete");
  assert.equal(low.store.rows.get(fx.key)?.level, "complete");
  const high = await run("complete");
  assert.equal(high.byKey.length, 0, "a complete row is not refetched");
  const lower = await run("complete", "minimal");
  assert.equal(lower.byKey.length, 0, "a complete row of a minimal query is not refetched, so never downgraded");
  assert.equal(lower.store.rows.get(fx.key)?.level, "complete");
});

test("a hidden-store key whose row has no level (old format) is fetched without the filter and restamped (kvl7.22)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const store = fakeStore({ tickets: [{ key: fx.key, hash: "old", parts: {} }], state: { watermarks: linkWm(T0 - 3_600_000) } });
  const jira = jiraOver({}, { [fx.key]: fx });
  await round(jira, store, []);
  const asked = jira.calls.filter((c) => c.jql.includes("key in ("));
  assert.ok(asked.length === 1 && !asked[0].jql.includes("updated >="));
  assert.equal(store.rows.get(fx.key)?.level, "minimal");
});
