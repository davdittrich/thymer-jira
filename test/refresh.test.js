// @ts-check
// Unit tests for src/refresh.js with the fakes from test/fakes.js: every rule of design File 20
// plus the G5 efficiency checks. node --test, no SDK, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ISSUE_CACHE_MAX, blockedBy, cacheIssue, closedGate, pasteFailureAction, refresh, upsertNow } from "../src/refresh.js";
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

/** True for the membership query of a target (step 0). @param {string} jql @param {string[]} fields */
const isMembership = (jql, fields) => fields.join() === "key,updated" && !jql.startsWith("key");
/** True for a target's updated batch (step 1). @param {string} jql */
const isBatch = (jql) => /ORDER BY updated ASC$/.test(jql);

/** Runs one round with a settled time zone. @param {any} jira @param {any} store @param {any[]} targets @param {{ reconcile?: boolean, session?: any, config?: Record<string, any> }} [o] */
const round = (jira, store, targets, { reconcile = false, session = newSession({ timeZone: "UTC" }), config = {} } = {}) =>
  refresh({ jira, store, config: cfg(targets, config), session, now: fixedNow(), reconcile });

/** A seeded ticket row exactly as a stored stamp of `level` reads back. @param {any} issue @param {string} level */
const rowOf = (issue, level) => ({ key: issue.key, ...readStamp(owned(level, issue).stamp) });

/** The links watermark a store holds after a round: its fingerprint is the one loadWatermarks builds. @param {number} wm */
const linkWm = (wm) => ({ links: { wm, fp: JSON.stringify({ template: TEMPLATE, site: SITE }) } });

// ---------------------------------------------------------------- two devices (v1ja)

test("two devices share one store: B's old cached issue never puts the old title back over A's new one (v1ja)", async () => {
  const world = {
    "A-1": mkIssue("A-1", { updated: "2026-12-01T10:00:00.000Z", fields: { summary: "OLD" } }),
    "A-2": mkIssue("A-2", { updated: "2026-12-01T10:00:00.000Z" }),
  };
  const jira = jiraOver({ "project = PROJ": ["A-1", "A-2"] }, world);
  const store = fakeStore({ notes: { n1: [] } });
  const a = newSession({ timeZone: "UTC" });
  const b = newSession({ timeZone: "UTC" });
  const title = () => store.notes.get("n1")?.find((l) => l.key === "A-1")?.title;
  await round(jira, store, [target1], { session: a });
  await round(jira, store, [target1], { session: b });
  world["A-1"] = mkIssue("A-1", { updated: "2026-12-01T11:00:00.000Z", fields: { summary: "NEW" } });
  world["A-2"] = mkIssue("A-2", { updated: "2026-12-01T12:00:00.000Z" }); // moves the shared watermark past A-1
  await round(jira, store, [target1], { session: a });
  assert.equal(title(), "A-1 NEW");
  await round(jira, store, [target1], { session: b });
  assert.equal(title(), "A-1 NEW");
});

test("a missing line whose cached issue is not current is fetched by key (v1ja)", async () => {
  const fresh = mkIssue("A-1", { updated: "2026-12-01T11:00:00.000Z", fields: { summary: "NEW" } });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": fresh });
  const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(fresh, "minimal")], state: { watermarks: { t1: { wm: Date.parse("2026-12-02T00:00:00Z"), fp: JSON.stringify({ jql: target1.jql, level: target1.level, note: target1.note, template: TEMPLATE, site: SITE }) } } } });
  const session = newSession({ timeZone: "UTC" });
  session.issueCache.set("A-1", mkIssue("A-1", { fields: { summary: "OLD" } }));
  await round(jira, store, [target1], { session });
  assert.equal(store.notes.get("n1")?.[0].title, "A-1 NEW");
  assert.equal(jira.calls.filter((c) => c.jql === "key in (A-1)").length, 1);
});

// ---------------------------------------------------------------- blockedBy

test("blockedBy names the first closed gate: no-token, site-mismatch, auth-halt, cooldown, running, recent", () => {
  const base = { now: T0 + 600_001, round: T0, running: false, authHalt: false, hasToken: true, hasSite: true, siteMismatch: false, localCooldownUntil: 0 };
  assert.equal(blockedBy(base), null);
  assert.equal(blockedBy({ ...base, hasToken: false }), "no-token");
  assert.equal(blockedBy({ ...base, siteMismatch: true }), "site-mismatch");
  assert.equal(blockedBy({ ...base, running: true }), "running");
  assert.equal(blockedBy({ ...base, authHalt: true }), "auth-halt");
  assert.equal(blockedBy({ ...base, localCooldownUntil: T0 + 700_000 }), "cooldown");
  assert.equal(blockedBy({ ...base, round: T0 + 600_001 }), "recent"); // 10 minutes old or more only
  assert.equal(blockedBy({ ...base, round: null }), null); // no round yet
});

test("blockedBy answers no-site when no site is saved, after the token, mismatch and halt gates", () => {
  const base = { now: T0 + 600_001, round: T0, running: false, authHalt: false, hasToken: true, hasSite: false, siteMismatch: false, localCooldownUntil: 0 };
  assert.equal(blockedBy(base), "no-site"); // a token stored before Save writes no link to https:///browse
  assert.equal(blockedBy({ ...base, running: true }), "no-site"); // the gate sits before running and recent
  assert.equal(blockedBy({ ...base, round: T0 + 600_001 - 1 }), "no-site");
  assert.equal(blockedBy({ ...base, hasToken: false }), "no-token");
  assert.equal(blockedBy({ ...base, hasToken: false, hasSite: false }), "no-token"); // neither: the token text stays
  assert.equal(blockedBy({ ...base, siteMismatch: true }), "site-mismatch");
  assert.equal(blockedBy({ ...base, authHalt: true }), "auth-halt");
});

test("closedGate owns the gate set paste shares with a round — token, mismatch, halt, cooldown", () => {
  const base = { now: T0 + 60_001, hasToken: true, siteMismatch: false, authHalt: false, localCooldownUntil: 0 };
  assert.equal(closedGate(base), null);
  assert.equal(closedGate({ ...base, hasToken: false }), "no-token");
  assert.equal(closedGate({ ...base, siteMismatch: true }), "site-mismatch");
  assert.equal(closedGate({ ...base, authHalt: true }), "auth-halt");
  assert.equal(closedGate({ ...base, localCooldownUntil: T0 + 70_000 }), "cooldown");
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
  assert.ok(res.errors?.some((e) => /query "project = PROJ".*500.*not removed/.test(String(e instanceof Error ? e.message : e))), "the cap is reported");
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
  assert.match(String(/** @type {any} */ (res.errors?.[0])?.message), /query "project = OTHER" no longer exists/);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"]);
  assert.equal(store.writes.upserts, 1, "the query of the gone note upserts nothing");
  assert.deepEqual(jira.calls.filter((/** @type {any} */ c) => c.jql.includes("OTHER")), []);
});

test("a query whose note is gone sends no request, and the restored note gets the title changed meanwhile (bcv1)", async () => {
  const world = { "A-1": mkIssue("A-1", { fields: { summary: "old" } }) };
  const store = fakeStore({ notes: { n1: [] } });
  const jira = () => jiraOver({ "project = PROJ": ["A-1"] }, world);
  await round(jira(), store, [target1]);
  const lines = /** @type {any} */ (store.notes.get("n1"));
  const mark = await store.state.getWatermark("t1");
  store.notes.delete("n1");
  world["A-1"] = mkIssue("A-1", { updated: "2026-12-05T10:00:00.000Z", fields: { summary: "new" } });
  for (let i = 0; i < 2; i++) {
    const gone = jira();
    const res = await round(gone, store, [target1]);
    assert.deepEqual(gone.calls.filter((/** @type {any} */ c) => c.jql.includes("PROJ")), []);
    assert.match(String(/** @type {any} */ (res.errors?.[0])?.message), /query "project = PROJ" no longer exists/);
  }
  assert.deepEqual(await store.state.getWatermark("t1"), mark);
  store.notes.set("n1", lines);
  await round(jira(), store, [target1]);
  assert.equal(store.notes.get("n1")?.[0]?.title, "A-1 new");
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

/**
 * One query over A-1 (also linked) and A-2 (only stored), and Z-9 that only a link names. The query's
 * watermark is ahead of the links watermark `WM`, so its batch fetches none of them.
 * @param {string | undefined} updated of A-1 and A-2 @param {{ reconcile?: boolean, stale?: boolean }} [o]
 */
async function memberKeyRound(updated, { reconcile = false, stale = false } = {}) {
  const WM = T0 - 3_600_000;
  const world = /** @type {Record<string, any>} */ ({ "A-1": mkIssue("A-1", { updated }), "A-2": mkIssue("A-2", { updated }), "Z-9": mkIssue("Z-9", { updated: UPDATED_1 }) });
  for (const k of ["A-1", "A-2"]) world[k].fields.updated = updated;
  const q = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const fp = JSON.stringify({ jql: q.jql, level: q.level, note: q.note, template: TEMPLATE, site: SITE });
  const store = fakeStore({
    notes: { n1: [{ key: "A-1" }, { key: "A-2" }] },
    tickets: ["A-1", "A-2"].map((k) => ({ ...rowOf(mkIssue(k, { updated: UPDATED_1 }), "minimal"), ...(stale ? { level: undefined } : {}) })),
    links: ["A-1", "Z-9"].map((k) => pinLink(k, { line: `L-${k}` })),
    state: { watermarks: { q1: { wm: T0, fp }, ...linkWm(WM) }, ...(reconcile ? DAILY : {}) },
  });
  // A stale member is fetched by step 3; only one that step 3 did not get reaches the link step.
  const omitted = (/** @type {string} */ jql) => (stale && jql === "key in (A-1, A-2)" ? { issues: [] } : undefined);
  const jira = jiraOver({ "project = Q1": ["A-1", "A-2"] }, world, omitted);
  await round(jira, store, [q], { reconcile });
  return jira.calls.map((c) => c.jql).filter((j) => j.includes("key in ("));
}

test("a member whose updated time the links filter would drop is not asked again; a key no query names still is (8z2w)", async () => {
  const asked = await memberKeyRound(UPDATED_1);
  assert.equal(asked.length, 1, String(asked));
  assert.match(asked[0], /^\(key in \(Z-9\)\) AND updated >=/);
});

test("a member the links filter would return, or with no readable updated time, is still asked (8z2w)", async () => {
  // 90 s below the links watermark: inside the 2-minute overlap, and no batch fetched it.
  for (const updated of [new Date(T0 - 3_600_000 - 90_000).toISOString(), "unreadable"]) {
    const asked = await memberKeyRound(updated);
    assert.ok(asked.some((j) => j.includes("key in (A-1, Z-9)")), `link key, ${updated}: ${asked}`);
    assert.ok(asked.some((j) => j.includes("key in (A-2)")), `stored key, ${updated}: ${asked}`);
  }
});

test("without the updated filter an old member is still asked: the daily link pass and a stale row (8z2w)", async () => {
  const daily = await memberKeyRound(UPDATED_1, { reconcile: true });
  assert.ok(daily.includes("key in (A-1, Z-9)"), String(daily));
  const staleRows = await memberKeyRound(UPDATED_1, { stale: true });
  assert.ok(staleRows.includes("key in (A-1)") && staleRows.includes("key in (A-2)"), String(staleRows));
});

test("a second, unchanged round of one query with stored members and one link asks no key (8z2w)", async () => {
  const world = { "A-1": mkIssue("A-1", { updated: UPDATED_1 }), "A-2": mkIssue("A-2", { updated: "2026-12-02T10:00:00.000Z" }) };
  const store = fakeStore({ notes: { n1: [] }, links: [pinLink("A-1")] });
  const queries = { "project = PROJ": ["A-1", "A-2"] };
  const session = newSession({ timeZone: "UTC" });
  await round(jiraOver(queries, world), store, [target1], { session });
  const jira = jiraOver(queries, world);
  await round(jira, store, [target1], { session });
  assert.equal(jira.requestCount, 2, JSON.stringify(jira.calls.map((c) => c.jql))); // membership + batch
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

test("a batch's watermark stops at the start of the round: an issue updated after it stays in the next window (uxb9)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1", { updated: "2026-12-15T12:10:00.000Z" }) }), store, [target1]);
  assert.equal((await store.state.getWatermark("t1"))?.wm, T0);
});

test("the links watermark stops at the start of the round: a member that leaves its query mid-round is updated by the next round (uxb9)", async () => {
  const queries = { "project = PROJ": ["A-1"] };
  /** @type {Record<string, any>} */ const world = { "B-2": mkIssue("B-2", { updated: "2026-12-15T12:06:00.000Z" }) };
  let moved = false;
  const hook = (/** @type {string} */ jql, /** @type {string[]} */ fields) => {
    if (moved || !isMembership(jql, fields)) return undefined;
    moved = true; // A-1 changes after the membership search and leaves the query
    queries["project = PROJ"] = [];
    world["A-1"] = mkIssue("A-1", { updated: "2026-12-15T12:01:00.000Z", fields: { summary: "NEW" } });
    return { issues: [mkIssue("A-1", { updated: "2026-12-01T10:00:00.000Z" })] };
  };
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 x" }, { line: "L2", page: "P2", key: "B-2", title: "B-2 x" }], state: { watermarks: linkWm(T0 - 3_600_000) } });
  const jira = jiraOver(queries, world, hook);
  await round(jira, store, [target1]);
  assert.equal((await store.state.getWatermark("links"))?.wm, T0, "the links watermark stops at the start of the round");
  await refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow(T0 + 660_000) });
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 NEW");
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

test("links of another site cause no request and no write, marked or not; one without a site stays (gy9t)", async () => {
  const store = fakeStore({
    links: [
      { line: "L1", page: "P1", key: "OLD-1", title: "OLD-1 x", site: "other.example" },
      { line: "L2", page: "P1", key: "OLD-2", title: "OLD-2 gone (not found)", site: "other.example" },
      { line: "L3", page: "P1", key: "A-3", title: "A-3 x" },
      { line: "L4", page: "P1", key: "A-4", title: "A-4 gone (not found)", site: SITE },
    ],
    state: { reconciled: T0 - 86_400_000 },
  });
  const jira = fakeJira({ respond: (jql) => ({ issues: ["A-3", "A-4", "OLD-1", "OLD-2"].filter((k) => jql.includes(k)).map((k) => mkIssue(k)) }) });
  await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  const asked = jira.calls.map((c) => c.jql).join(" ");
  assert.match(asked, /A-3/);
  assert.match(asked, /A-4/);
  assert.doesNotMatch(asked, /OLD-/);
  assert.equal(store.links.get("L1|OLD-1")?.title, "OLD-1 x");
  assert.equal(store.links.get("L2|OLD-2")?.title, "OLD-2 gone (not found)");
});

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
  const jira = fakeJira({ respond: (_jql, fields) => (fields.includes("summary") ? { issues: [mkIssue("A-1", { fields: { summary: "back" } })] } : { issues: [] }) });
  const res = await refresh({ jira, store, config: cfg(), session: newSession({ timeZone: "UTC" }), now: fixedNow(), reconcile: true });
  assert.equal(res.errors?.length, 1);
  assert.ok(String(/** @type {any} */ (res.errors?.[0])?.message ?? "").includes("segment gone"));
  assert.equal(store.links.get("L1|A-1")?.title, "A-1 gone (not found)", "the mark stays until a rewrite lands");
  assert.equal(await store.state.getReconciled(), T0, "a failed write is retried tomorrow, not every round (50w)");
});

test("a rate error with Retry-After cools down closedGate for its full wait, not just the shared round (S11)", async () => {
  const store = fakeStore({ notes: { n1: [] }, state: { round: T0 - 3_600_000 } });
  const jira = fakeJira({ respond: () => { throw jiraErr("rate", 300_000); } });
  const session = newSession({ timeZone: "UTC" });
  await round(jira, store, [target1], { session });
  assert.equal(session.localCooldownUntil, T0 + 300_000, "the local cooldown honours Retry-After like the shared round");
  assert.equal(closedGate({ now: T0 + 61_000, hasToken: true, siteMismatch: false, authHalt: false, localCooldownUntil: session.localCooldownUntil }), "cooldown", "gates stay shut at 61 s");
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

test("an unfiltered link request offers the session's completed comments for an unchanged issue (35re)", async () => {
  const comment = { total: 25, comments: [{ id: "1" }] };
  const session = newSession({ timeZone: "UTC" });
  cacheIssue(session, "A-1", mkIssue("A-1", { fields: { comment } }));
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 summary" }], tickets: [{ key: "A-1", hash: "h", level: "complete", parts: { description: "d", comments: "c" } }] });
  /** @type {any[]} */ const asked = [];
  const jira = fakeJira();
  const inner = /** @type {any} */ (jira.search);
  jira.search = /** @type {any} */ ((/** @type {string} */ jql, /** @type {string[]} */ fields, /** @type {any} */ o) => { if (jql.startsWith("key in (")) asked.push(o); return inner(jql, fields, o); });
  await refresh({ jira, store, config: cfg(), session, now: fixedNow(), reconcile: true });
  assert.equal(asked.length, 1, "one unfiltered link request");
  assert.equal(asked[0]?.known?.(mkIssue("A-1", { fields: { comment: { total: 25 } } })), comment, "offers the held list");
});

test("a rate limit in the link phase keeps the target work (96d)", async () => {
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "L1", page: "P1", key: "Z-9", title: "Z-9 x" }] });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql) => { if (jql.includes("key in")) throw jiraErr("rate"); return undefined; });
  await refresh({ jira, store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: fixedNow() });
  assert.ok(store.rows.has("A-1"), "the record was written");
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1"], "and its region");
  assert.equal((await store.state.getWatermark("t1"))?.wm, Date.parse(UPDATED_1));
});

/** A store that two clean rounds filled with A-1 as "old", and the world whose A-1 then changed to "new", an hour before B-2: the overlap of the watermark does not reach back to it. @param {any} [target] */
async function behindEnv(target = target1) {
  const world = { "A-1": mkIssue("A-1", { fields: { summary: "old" } }), "B-2": mkIssue("B-2") };
  const store = fakeStore({ notes: { n1: [], n2: [] } });
  const jira = (/** @type {Parameters<typeof jiraOver>[2]} */ hook = undefined) => jiraOver({ "project = PROJ": ["A-1", "B-2"] }, world, hook);
  await round(jira(), store, [target]);
  await round(jira(), store, [target]);
  world["A-1"] = mkIssue("A-1", { updated: "2026-12-05T10:00:00.000Z", fields: { summary: "new" } });
  world["B-2"] = mkIssue("B-2", { updated: "2026-12-05T11:00:00.000Z" });
  return { store, jira, title: () => store.notes.get("n1")?.[0]?.title };
}
/** The `updated >=` bound of each batch that `jira` was asked. @param {any} jira */
const batchSince = (jira) => jira.calls.filter((/** @type {any} */ c) => isBatch(c.jql)).map((/** @type {any} */ c) => /updated >= "([^"]+)"/.exec(c.jql)?.[1]);

test("after a round that stopped between the tickets and the lines, the next round shows the new title, and the one after asks from the watermark (5yr4)", async () => {
  for (const stop of ["cancel", "rate"]) {
    const { store, jira, title } = await behindEnv();
    const cut = jira((jql) => { if (stop === "rate" && isBatch(jql) && jql.includes("OTHER")) throw jiraErr("rate"); return undefined; });
    const upsert = store.state.setWatermark;
    if (stop === "cancel") {
      let stopped = false;
      cut.cancelled = () => stopped;
      store.state.setWatermark = async (...a) => { const ok = await upsert(...a); stopped = true; return ok; };
    }
    await round(cut, store, [target1, target2]);
    store.state.setWatermark = upsert;
    assert.equal(title(), "A-1 old", `${stop}: the round stopped before the lines`);
    assert.equal((await store.state.getWatermark("t1"))?.wm, Date.parse("2026-12-05T11:00:00Z"), `${stop}: the watermark is saved (96d)`);
    await round(jira(), store, [target1]);
    assert.equal(title(), "A-1 new", stop);
    const next = jira();
    await round(next, store, [target1]);
    assert.deepEqual(batchSince(next), ["2026-12-05 10:58"], `${stop}: from the watermark again`);
  }
});

test("a round that stopped in the first sync of a query makes the next one start from the beginning (5yr4)", async () => {
  const store = fakeStore({ notes: { n1: [{ key: "A-1", title: "A-1 old" }], n2: [] } });
  const world = { "A-1": mkIssue("A-1") };
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world, (jql) => { if (jql.includes("OTHER") && isBatch(jql)) throw jiraErr("rate"); return undefined; }), store, [target1, target2]);
  const next = jiraOver({ "project = PROJ": ["A-1"] }, world);
  await round(next, store, [target1]);
  assert.deepEqual(batchSince(next), ["1970-01-01 00:00"]);
  assert.equal(store.notes.get("n1")?.[0].title, "A-1 summary of A-1");
});

test("a failed note write keeps the mark, so the next round shows the new title; an unchanged round writes no state for the query (5yr4)", async () => {
  const { store, jira, title } = await behindEnv();
  const write = store.results.write;
  store.results.write = async () => { throw new Error("note write failed"); };
  await round(jira(), store, [target1]);
  store.results.write = write;
  await round(jira(), store, [target1]);
  assert.equal(title(), "A-1 new");
  /** @type {any[][]} */ const sent = [];
  const set = store.state.setWatermark;
  store.state.setWatermark = async (...a) => (sent.push(a), set(...a));
  await round(jira(), store, [target1]);
  assert.deepEqual(sent, []);
});

test("a switch to a table leaves no mark, and a batch cut at 500 sets none (5yr4)", async () => {
  const { store, jira } = await behindEnv();
  const other = (/** @type {string} */ jql) => { if (isBatch(jql) && jql.includes("OTHER")) throw jiraErr("rate"); return undefined; };
  await round(jira(other), store, [target1, target2]);
  assert.equal((await store.state.getWatermark("t1"))?.behind, Date.parse(UPDATED_1));
  await round(jira(), store, [{ ...target1, form: "table" }]);
  assert.equal((await store.state.getWatermark("t1"))?.behind, undefined);

  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const world = Object.fromEntries(many.map((k, i) => [k, mkIssue(k, { updated: new Date(Date.parse(UPDATED_1) + i * 60_000).toISOString() })]));
  const cut = fakeStore({ notes: { n1: [], n2: [] } });
  await round(jiraOver({ "project = PROJ": many }, world, other), cut, [target1, target2]);
  const saved = await cut.state.getWatermark("t1");
  assert.ok(saved?.wm, "the batch moves on");
  assert.equal(saved.behind, undefined);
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

test("tickets that came before a refused page are stored, and a missing one is not asked again (x3tq)", async () => {
  const world = { "A-1": mkIssue("A-1"), "A-2": mkIssue("A-2") };
  const store = fakeStore({ notes: { n1: [] } });
  const jira = jiraOver({ "project = PROJ": ["A-1", "A-2"] }, world, (jql) => (isBatch(jql) ? { issues: [] } : undefined));
  const refusal = jiraErr("bad-request");
  const search = jira.search;
  jira.search = async function* (jql, fields) {
    for await (const issue of search(jql, fields)) {
      if (jql.startsWith("key in") && issue.key === "A-2") throw refusal; // the second page
      yield issue;
    }
  };
  const res = await round(jira, store, [target1]);
  assert.deepEqual([...store.rows.keys()], ["A-1"]);
  assert.equal(jira.calls.filter((c) => c.jql.startsWith("key in") && c.jql.includes("A-2")).length, 1);
  assert.deepEqual(res.errors?.map((/** @type {any} */ e) => [e.message, e.query]), [[refusal.message, 'query "project = PROJ"']]);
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

/** Counts the writes of the shared round. @param {any} store @returns {number[]} */
const roundWrites = (store) => {
  /** @type {number[]} */ const sent = [];
  const set = store.state.setRound;
  store.state.setRound = async (/** @type {number} */ ms) => (sent.push(ms), set(ms));
  return sent;
};

test("upsertNow upserts one key at the given level and never writes the shared round (kvl7.14, 5225)", async () => {
  const store = fakeStore({ state: { round: T0 - 3_600_000 } });
  const sent = roundWrites(store);
  const jira = jiraOver({}, { "A-1": mkIssue("A-1") });
  const res = /** @type {any} */ (await upsertNow(nowDeps(jira, store), ["A-1"], "complete"));
  assert.deepEqual([...res.fetched.keys()], ["A-1"]);
  assert.equal(store.writes.upserts, 1);
  assert.ok(store.upserted[0].own.parts.comments, "at the asked level");
  assert.ok(jira.calls[0].fields.includes("comment"));
  assert.deepEqual(sent, []);
});


test("upsertNow returns the halted outcome of an auth failure, and a rate limit sets only the local cooldown (kvl7.14, 5225)", async () => {
  for (const kind of ["auth", "rate"]) {
    const store = fakeStore({ state: { round: T0 - 3_600_000 } });
    const sent = roundWrites(store);
    const deps = nowDeps(fakeJira({ respond: () => { throw jiraErr(kind); } }), store);
    const res = /** @type {any} */ (await upsertNow(deps, ["A-1"], "minimal"));
    assert.equal(res.halted, kind === "auth" ? "auth" : undefined);
    assert.equal(res.errors.length, 1);
    assert.equal(deps.session.localCooldownUntil > T0, kind === "rate");
    assert.equal(store.writes.upserts, 0);
    assert.deepEqual(sent, []);
  }
});

test("upsertNow on one device does not stop the round of another that renews its lock meanwhile (5225)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  let t = T0;
  /** @type {() => void} */ let answer = () => {};
  const asked = new Promise((r) => { answer = () => r(undefined); });
  /** @type {Promise<any> | null} */ let other = null;
  const deviceB = { ...fakeJira(), search: async function* () { await asked; yield mkIssue("B-9"); } };
  const upsert = store.tickets.upsert;
  store.tickets.upsert = async (/** @type {[any, any, any]} */ ...a) => {
    if (!other) {
      other = upsertNow({ ...nowDeps(deviceB, store), now: () => T0 + 1_000 }, ["B-9"], "minimal");
      await new Promise((r) => setTimeout(r)); // device B now waits for Jira
      t += 300_000; // device A renews its lock at its next write
    }
    return upsert(...a);
  };
  const world = { "A-1": mkIssue("A-1"), "A-2": mkIssue("A-2") };
  const res = await refresh({ jira: jiraOver({ "project = PROJ": ["A-1", "A-2"] }, world), store, config: cfg([target1]), session: newSession({ timeZone: "UTC" }), now: () => t, reconcile: false });
  answer();
  assert.deepEqual([...(await /** @type {any} */ (other)).fetched.keys()], ["B-9"]);
  assert.equal(res.errors, undefined);
  assert.deepEqual(store.notes.get("n1")?.map((l) => l.key), ["A-1", "A-2"]);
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

test("an off pinned entry whose key Jira answers 400 does not stop a query member from being stored in the round (rivm)", async () => {
  const member = mkIssue("M-1", { updated: UPDATED_1 });
  const fp = JSON.stringify({ jql: target1.jql, level: target1.level, note: target1.note, template: TEMPLATE, site: SITE });
  const store = fakeStore({ notes: { n1: [] }, links: [pinLink("D-9", { level: "minimal", off: true })], state: { watermarks: { t1: { wm: T0 - 3_600_000, fp } } } });
  const jira = jiraOver({ "project = PROJ": ["M-1"] }, { "M-1": member }, (jql) => {
    if (jql.includes("D-9")) throw jiraErr("bad-request");
  });
  await round(jira, store, [target1]);
  assert.ok(store.upserted.some((u) => u.key === "M-1"), "the member is stored in the first round");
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

// ---------------------------------------------------------------- table notes (kvl7.25)

const tableTarget = { ...target1, form: "table" };
/** The data rows of a note's table: its cells, the key cell first. @param {ReturnType<typeof fakeStore>} store */
const tableRows = (store) => (store.tables.get("n1")?.md ?? "").split("\n").slice(2).map((l) => l.slice(2, -2).split(" | "));
const keyCell = (/** @type {string} */ k) => `[${k}](https://${SITE}/browse/${k})`;

test("a table query writes a header and one row per ticket in query order, with the fields of its level (kvl7.25)", async () => {
  const world = { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2", { updated: "2026-12-02T10:00:00.000Z" }) };
  const store = fakeStore({ notes: { n1: [{ key: "OLD-1" }] } });
  const res = await round(jiraOver({ "project = PROJ": ["B-2", "A-1"] }, world), store, [tableTarget]);
  assert.equal(res.errors, undefined);
  assert.equal(res.written, 3, "two records and one table");
  assert.deepEqual(store.tables.get("n1")?.keys, ["B-2", "A-1"]);
  assert.equal(store.tables.get("n1")?.md.split("\n")[0], "| Key | Summary | Status |");
  assert.deepEqual(tableRows(store), [[keyCell("B-2"), "summary of B-2", "To Do"], [keyCell("A-1"), "summary of A-1", "To Do"]]);
  assert.deepEqual(store.resultEntries, [], "the list writer did not run");
});

test("a table ticket without a column field is fetched once by key, then its cell is empty (kvl7.25)", async () => {
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "customfield_1", name: "Team" }], extended: [], complete: [] };
  const world = { "A-1": mkIssue("A-1"), "B-2": mkIssue("B-2", { fields: { customfield_1: { value: "Red" } } }) };
  const jira = jiraOver({ "project = PROJ": ["A-1", "B-2"] }, world);
  const store = fakeStore({ notes: { n1: [] } });
  const res = await round(jira, store, [tableTarget], { config: { fields } });
  assert.equal(res.errors, undefined);
  assert.deepEqual(jira.calls.filter((c) => c.jql.startsWith("key in")).map((c) => c.jql), ["key in (A-1)"]);
  assert.deepEqual(tableRows(store), [[keyCell("A-1"), "summary of A-1", ""], [keyCell("B-2"), "summary of B-2", "Red"]]);
});

test("a current cached issue that lacks a column field is fetched, at the highest of its own and the query's level (kvl7.25)", async () => {
  const issue = mkIssue("A-1", { fields: { priority: { name: "High" }, assignee: null, description: null, comment: { comments: [], total: 0 } } });
  const { priority: _, ...bare } = issue.fields;
  const q = { ...tableTarget, level: "extended" };
  const fp = JSON.stringify({ jql: q.jql, level: q.level, note: q.note, template: TEMPLATE, site: SITE });
  const store = fakeStore({ notes: { n1: [] }, links: [{ line: "l", page: "p", key: "A-1", title: "t", level: "complete" }], tickets: [rowOf(issue, "complete")], state: { watermarks: { t1: { wm: T0, fp }, ...linkWm(T0) } } });
  const session = newSession({ timeZone: "UTC" });
  session.issueCache.set("A-1", { ...issue, fields: bare });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue });
  await round(jira, store, [q], { session });
  const asked = jira.calls.filter((c) => c.jql === "key in (A-1)");
  assert.equal(asked.length, 1);
  assert.ok(asked[0].fields.includes("comment"), "at complete, the level of its pin");
  assert.deepEqual(tableRows(store), [[keyCell("A-1"), "summary of A-1", "To Do", "High", ""]]);
});

test("a ticket that Jira does not return leaves the table as it is, with a report (kvl7.25)", async () => {
  const gone = mkIssue("A-2");
  const store = fakeStore({ notes: { n1: [] }, tables: { n1: { keys: ["OLD-1"], signature: "old" } }, state: DAILY });
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql, fields) => (isMembership(jql, fields) ? { issues: [mkIssue("A-1"), gone] } : undefined));
  const res = await round(jira, store, [tableTarget], { reconcile: true });
  assert.equal(store.tables.get("n1")?.signature, "old");
  assert.match(String(res.errors?.at(-1)), /query "project = PROJ".*A-2.*table/);
  assert.deepEqual([...store.orphanCalls[0].regionKeys].sort(), ["A-1", "A-2", "OLD-1"], "every key stays protected");
});

test("an unchanged table asks only the membership: no by-key fetch and no write, also on a device with an empty cache (kvl7.25)", async () => {
  const world = { "A-1": mkIssue("A-1") };
  const store = fakeStore({ notes: { n1: [] } });
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [tableTarget]);
  const first = { ...store.writes };
  const batchEmpty = (/** @type {string} */ jql) => (isBatch(jql) ? { issues: [] } : undefined);
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, world, batchEmpty);
  const res = await round(jira, store, [tableTarget]);
  assert.equal(res.errors, undefined);
  assert.ok(!jira.calls.some((c) => c.jql === "key in (A-1)"), JSON.stringify(jira.calls));
  assert.deepEqual(store.writes, first);
  world["A-1"] = mkIssue("A-1", { updated: "2026-12-05T10:00:00.000Z", fields: { summary: "new" } }); // positive control: a moved update time writes again
  await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [tableTarget]);
  assert.equal(tableRows(store)[0][1], "new");
});

test("a changed field list or field name writes the table again (kvl7.25)", async () => {
  const world = { "A-1": mkIssue("A-1") };
  const store = fakeStore({ notes: { n1: [] } });
  const heads = [];
  for (const name of ["Status", "State"]) {
    await round(jiraOver({ "project = PROJ": ["A-1"] }, world), store, [tableTarget], { config: { fields: { minimal: [{ id: "summary", name: "Summary" }, { id: "status", name }], extended: [], complete: [] } } });
    heads.push(store.tables.get("n1")?.md.split("\n")[0]);
  }
  assert.deepEqual(heads, ["| Key | Summary | Status |", "| Key | Summary | State |"]);
});

test("200 tickets give 199 rows and a message, and the keys past the last row stay protected (kvl7.25)", async () => {
  const many = Array.from({ length: 200 }, (_, i) => `M-${i + 1}`);
  const world = Object.fromEntries(many.map((k) => [k, mkIssue(k)]));
  const store = fakeStore({ notes: { n1: [] }, tables: { n1: { keys: ["OLD-1"], signature: "old" } }, state: DAILY });
  const res = await round(jiraOver({ "project = PROJ": many }, world), store, [tableTarget], { reconcile: true });
  assert.equal(tableRows(store).length, 199);
  assert.deepEqual(store.tables.get("n1")?.keys, many.slice(0, 199));
  assert.match(String(res.errors?.at(-1)), /query "project = PROJ".*199.*: 1 ticket is not shown/);
  const kept = store.orphanCalls[0].regionKeys;
  assert.ok(kept.has("M-200") && kept.has("OLD-1"));
});

test("a membership cut at 500 says at least how many tickets a table leaves out, and nothing about kept lines (kvl7.25)", async () => {
  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const world = Object.fromEntries(many.map((k) => [k, mkIssue(k)]));
  const store = fakeStore({ notes: { n1: [{ key: "OLD-1" }] } });
  const res = await round(jiraOver({ "project = PROJ": many }, world, (jql) => (isBatch(jql) ? { issues: many.slice(0, 500).map((k) => world[k]) } : undefined)), store, [tableTarget]);
  const said = (res.errors ?? []).map(String);
  assert.ok(said.some((e) => /at least 301 tickets are not shown/.test(e)), said.join("\n"));
  assert.ok(!said.some((e) => /not removed/.test(e)));
  assert.deepEqual(store.tables.get("n1")?.keys, many.slice(0, 199), "a held key is not appended");
});

test("a table query without tickets clears the region through the list writer; a gone note is reported (kvl7.25)", async () => {
  const store = fakeStore({ notes: { n1: [] }, tables: { n1: { keys: ["OLD-1"], signature: "old" } } });
  await round(jiraOver({}, {}), store, [tableTarget]);
  assert.deepEqual(store.resultEntries, [{ guid: "n1", entries: [] }]);
  assert.equal(store.tables.has("n1"), false);
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }), fakeStore(), [tableTarget]);
  assert.match(String(res.errors?.at(-1)), /the note of query "project = PROJ" no longer exists/);
});

test("a list write over the keys of a table fetches the ticket of each line it creates, and a truncated one appends no table key (1x92)", async () => {
  const tables = { n1: { keys: ["A-1"], signature: "old" } };
  const issue = mkIssue("A-1");
  const store = fakeStore({ notes: { n1: [] }, tables, tickets: [rowOf(issue, "minimal")], state: { watermarks: linkWm(T0) } });
  const batchEmpty = (/** @type {string} */ jql) => (isBatch(jql) ? { issues: [] } : undefined);
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }, batchEmpty);
  await round(jira, store, [target1]);
  assert.equal(jira.calls.filter((c) => c.jql === "key in (A-1)").length, 1);
  assert.equal(store.notes.get("n1")?.[0].title, "A-1 summary of A-1");

  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const cut = fakeStore({ notes: { n1: [{ key: "OLD-1" }] }, tables });
  await round(jiraOver({ "project = PROJ": many }, Object.fromEntries(many.map((k) => [k, mkIssue(k)])), batchEmpty), cut, [target1]);
  assert.deepEqual(cut.notes.get("n1")?.map((l) => l.key), [...many.slice(0, 500), "OLD-1"]);
});

test("a refused fetch for a table leaves the table and is the only error (etsf)", async () => {
  const issue = mkIssue("A-1");
  const store = fakeStore({ notes: { n1: [] }, tables: { n1: { keys: ["A-1"], signature: "old" } }, tickets: [rowOf(issue, "minimal")], state: { watermarks: linkWm(T0) } });
  const refusal = jiraErr("forbidden");
  const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }, (jql) => {
    if (jql === "key in (A-1)") throw refusal;
    return isBatch(jql) ? { issues: [] } : undefined;
  });
  const res = await round(jira, store, [tableTarget]);
  assert.equal(store.tables.get("n1")?.signature, "old");
  assert.deepEqual(res.errors?.map((/** @type {any} */ e) => [e.message, e.query]), [[refusal.message, 'query "project = PROJ"']]);
});

test("a table key that Jira omits is asked by key once per round, with one report (zka4)", async () => {
  const store = fakeStore({ notes: { n1: [] }, tables: { n1: { keys: ["OLD-1"], signature: "old" } } });
  const jira = jiraOver({}, {}, (jql, fields) => (isMembership(jql, fields) ? { issues: [mkIssue("A-1")] } : undefined));
  const res = await round(jira, store, [tableTarget]);
  assert.equal(jira.calls.filter((c) => c.jql === "key in (A-1)").length, 1);
  assert.equal(store.tables.get("n1")?.signature, "old");
  assert.equal(res.errors?.length, 1);
  assert.match(String(res.errors?.[0]), /did not return A-1/);
});

test("a ticket that a list fetched and that Jira refuses at the level of a table leaves the table, with no empty cells (zka4)", async () => {
  const store = fakeStore({ notes: { n1: [], n2: [] }, tables: { n1: { keys: ["A-1"], signature: "old" } } });
  const refusal = jiraErr("forbidden");
  const jira = jiraOver({ "project = PROJ": ["A-1"], "project = OTHER": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql) => {
    if (jql.startsWith("key in")) throw refusal;
    return isBatch(jql) && jql.includes("PROJ") ? { issues: [] } : undefined;
  });
  const res = await round(jira, store, [{ ...tableTarget, level: "extended" }, target2]);
  assert.equal(jira.calls.filter((c) => c.jql === "key in (A-1)").length, 1);
  assert.equal(store.tables.get("n1")?.signature, "old");
  assert.equal(store.notes.get("n2")?.[0].title, "A-1 summary of A-1", "the list shows the ticket");
  assert.deepEqual(res.errors, [refusal]);
});

test("a cached ticket that leaves the cache, or loses a field there, during a by-key fetch keeps its row and its line title (mull)", async () => {
  const a = mkIssue("A-1");
  const b = mkIssue("B-2");
  const { status: _, ...bare } = a.fields;
  for (const replacement of [undefined, { ...a, fields: bare }]) {
    for (const target of [tableTarget, target1]) {
      const store = fakeStore({ notes: { n1: [] }, tickets: [rowOf(a, "minimal"), rowOf(b, "minimal")], state: { watermarks: linkWm(T0) } });
      const session = newSession({ timeZone: "UTC" });
      cacheIssue(session, "A-1", a);
      const jira = jiraOver({ "project = PROJ": ["A-1", "B-2"] }, { "A-1": a, "B-2": b }, (jql) => {
        if (jql === "key in (B-2)") { session.issueCache.delete("A-1"); if (replacement) session.issueCache.set("A-1", replacement); }
        return isBatch(jql) ? { issues: [] } : undefined;
      });
      const res = await round(jira, store, [target], { session });
      assert.equal(res.errors, undefined);
      if (target === tableTarget) assert.deepEqual(tableRows(store), [[keyCell("A-1"), "summary of A-1", "To Do"], [keyCell("B-2"), "summary of B-2", "To Do"]]);
      else assert.deepEqual(store.notes.get("n1")?.map((l) => l.title), ["A-1 summary of A-1", "B-2 summary of B-2"]);
    }
  }
});

test("a round cancelled during a lock renewal, a by-key fetch or the read of a note writes nothing more (4wvc)", async () => {
  const issue = mkIssue("A-1");
  const seed = () => fakeStore({ notes: { n1: [] }, tickets: [rowOf(issue, "minimal")], state: { watermarks: linkWm(T0) } });
  const batchEmpty = (/** @type {string} */ jql) => (isBatch(jql) ? { issues: [] } : undefined);
  let stopped = false;
  const run = async (/** @type {any} */ store, /** @type {any} */ jira, /** @type {any} */ target, now = fixedNow()) => {
    stopped = false;
    jira.cancelled = () => stopped;
    await refresh({ jira, store, config: cfg([target]), session: newSession({ timeZone: "UTC" }), now, reconcile: false });
    assert.equal(stopped, true);
    assert.deepEqual(store.log, []);
  };

  const renewal = fakeStore({ notes: { n1: [] } });
  let t = T0;
  const set = renewal.state.setRound;
  let sent = 0;
  renewal.state.setRound = async (/** @type {number} */ ms) => { if (++sent === 2) stopped = true; return set(ms); };
  await run(renewal, jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }, (jql) => { if (isBatch(jql)) t += 120_000; return undefined; }), target1, () => t);

  await run(seed(), jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }, (jql) => { if (jql === "key in (A-1)") stopped = true; return batchEmpty(jql); }), target1);

  const table = seed();
  const read = table.results.read;
  table.results.read = async (/** @type {string} */ g) => { stopped = true; return read(g); };
  await run(table, jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": issue }), tableTarget);
});

// ---------------------------------------------------------------- a moved key (0uhd)

/** A Jira that answers the asked key ABC-1 with the issue `world["ABC-1"]`, moved to NEW-1. @param {Record<string, any>} world */
const movedJira = (world) => jiraOver({}, world, (jql) => (jql === "key = ABC-1" ? { issues: [world["ABC-1"]] } : undefined));
/** The by-key requests that ask for ABC-1 whatever its `updated` is. @param {any} jira */
const unfiltered = (jira) => jira.calls.map((/** @type {any} */ c) => c.jql).filter((/** @type {string} */ q) => q === "key = ABC-1" || (/^key in \([^)]*ABC-1/.test(q) && !q.includes("updated >=")));

test("a pinned key that moved is stored under the old key, and the next round neither asks for it unfiltered nor writes (0uhd)", async () => {
  const jira = movedJira({ "ABC-1": mkIssue("NEW-1") });
  const store = fakeStore({ links: [pinLink("ABC-1", { level: "minimal" })] });
  await round(jira, store, []);
  assert.deepEqual([...store.rows.keys()], ["ABC-1"]);
  assert.equal(store.links.get("L1|ABC-1")?.title, "NEW-1 summary of NEW-1");
  const before = { ...store.writes };
  jira.calls.length = 0;
  await round(jira, store, []);
  assert.deepEqual(unfiltered(jira), []);
  assert.deepEqual(store.writes, before);
});

test("the daily round updates the record of a moved key (0uhd)", async () => {
  const world = { "ABC-1": mkIssue("NEW-1") };
  const jira = movedJira(world);
  const store = fakeStore({ links: [pinLink("ABC-1", { level: "minimal" })] });
  await round(jira, store, []);
  world["ABC-1"] = mkIssue("NEW-1", { updated: "2026-12-02T10:00:00.000+0000", fields: { summary: "changed" } });
  store.upserted.length = 0;
  await round(jira, store, [], { reconcile: true });
  assert.deepEqual(store.upserted.map((u) => u.key), ["ABC-1"]);
  assert.equal(store.links.get("L1|ABC-1")?.title, "NEW-1 changed");
});

test("a stale record of a moved key with no link entry is updated once, not asked unfiltered in every round (0uhd)", async () => {
  const jira = movedJira({ "ABC-1": mkIssue("NEW-1") });
  const store = fakeStore({ tickets: [{ ...rowOf(mkIssue("ABC-1"), "minimal"), setId: "old" }], state: { watermarks: linkWm(T0 - 3_600_000) } });
  await round(jira, store, []);
  assert.deepEqual(store.upserted.map((u) => u.key), ["ABC-1"]);
  jira.calls.length = 0;
  await round(jira, store, []);
  assert.deepEqual(unfiltered(jira), []);
});

test("a moved ticket that changed after the links watermark is updated in the next normal round, and the round after sends one link request (8fmq)", async () => {
  const jira = movedJira({ "ABC-1": mkIssue("NEW-1", { updated: "2026-12-02T10:00:00.000+0000", fields: { summary: "changed" } }) });
  const store = fakeStore({ links: [pinLink("ABC-1", { level: "minimal" })], tickets: [rowOf(mkIssue("ABC-1"), "minimal")], state: { watermarks: linkWm(Date.parse("2026-12-01T12:00:00Z")) } });
  await round(jira, store, []);
  assert.deepEqual(store.upserted.map((u) => u.key), ["ABC-1"]);
  assert.equal(store.links.get("L1|ABC-1")?.title, "NEW-1 changed");
  jira.calls.length = 0;
  await round(jira, store, []);
  assert.equal(jira.calls.length, 1);
});

// ---------------------------------------------------------------- a message names its query (11ao)

const LONG_JQL = 'project = PROJ\nAND status = "In Progress" AND assignee = currentUser()';
const LONG_NAME = 'query "project = PROJ AND status = "In Progress…"';

test("a gone note names its query by the JQL, on one line and cut to 40 characters, and says what to do (11ao)", async () => {
  const res = await round(jiraOver({}, {}), fakeStore({ notes: {} }), [{ ...target1, jql: LONG_JQL }]);
  assert.equal(/** @type {any} */ (res.errors?.[0]).message, `the note of ${LONG_NAME} no longer exists — open Jira settings and remove the query or choose another note`);
});

test("a cut batch names its query by the JQL, never by its id (11ao)", async () => {
  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const world = Object.fromEntries(many.map((k) => [k, mkIssue(k)]));
  const res = await round(jiraOver({ "project = PROJ": many }, world), fakeStore({ notes: { n1: [] } }), [target1]);
  assert.deepEqual(res.errors?.map((/** @type {any} */ e) => e.message.split(":")[0]), ['query "project = PROJ"', 'query "project = PROJ"']);
});

test("a 400 of one query carries its name on a copy of the error, in the membership and in the batch (11ao)", async () => {
  for (const fails of [isMembership, isBatch]) {
    const thrown = Object.freeze(jiraErr("bad-request"));
    const jira = jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }, (jql, fields) => { if (fails(jql, fields)) throw thrown; return undefined; });
    const res = await round(jira, fakeStore({ notes: { n1: [] } }), [target1]);
    const [e] = /** @type {any[]} */ (res.errors);
    assert.deepEqual([e.kind, e.message, e.query], ["bad-request", thrown.message, 'query "project = PROJ"']);
  }
});

test("a store throw while a query's note is written carries the query's name (11ao)", async () => {
  const store = fakeStore({ notes: { n1: [] } });
  store.results.write = async () => { throw Object.freeze(new Error("region clash")); };
  const res = await round(jiraOver({ "project = PROJ": ["A-1"] }, { "A-1": mkIssue("A-1") }), store, [target1]);
  const [e] = /** @type {any[]} */ (res.errors);
  assert.deepEqual([e.message, e.query], ["region clash", 'query "project = PROJ"']);
});

test("a refused by-key chunk is named only when one query alone holds its keys (11ao)", async () => {
  const refuse = (/** @type {string} */ jql) => { if (jql.startsWith("key in")) throw jiraErr("bad-request"); return isBatch(jql) ? { issues: [] } : undefined; };
  const named = async (/** @type {Record<string, string[]>} */ queries) => {
    const res = await round(jiraOver(queries, { "A-1": mkIssue("A-1") }, refuse), fakeStore({ notes: { n1: [], n2: [] } }), [target1, target2]);
    return /** @type {any[]} */ (res.errors)[0].query;
  };
  assert.equal(await named({ "project = PROJ": ["A-1"], "project = OTHER": [] }), 'query "project = PROJ"');
  assert.equal(await named({ "project = PROJ": ["A-1"], "project = OTHER": ["A-1"] }), undefined);
});

test("upsertNow returns the errors of a normal run beside fetched and failed (7og2)", async () => {
  const deps = nowDeps(fakeJira({ respond: () => { throw jiraErr("forbidden"); } }), fakeStore({}));
  const res = /** @type {any} */ (await upsertNow(deps, ["A-1"], "minimal"));
  assert.deepEqual([res.fetched.size, res.failed.size, res.errors?.map((/** @type {any} */ e) => e.kind)], [0, 0, ["forbidden"]]);
});

test("a moved ticket's reply under its new key is not stored at the old key's level (06ya)", async () => {
  const moved = mkIssue("NEW-1");
  const store = fakeStore({ tickets: [rowOf(mkIssue("OLD-1"), "minimal"), rowOf(moved, "extended")], state: { watermarks: linkWm(T0) } });
  const jira = fakeJira({ respond: (jql) => ({ issues: jql.includes("OLD-1") ? [moved] : [] }) });
  await round(jira, store, []);
  assert.deepEqual(store.log.filter((w) => w.kind === "ticket" && w.id === "NEW-1"), []);
});

test("a query over the cap never downgrades the stamp of a ticket it did not list (06ya)", async () => {
  const fx = loadFixture("DEMOPL-4733");
  const changed = { ...fx, fields: { ...fx.fields, status: { name: "Done" } } };
  const many = Array.from({ length: 501 }, (_, i) => `M-${i}`);
  const world = Object.fromEntries([[fx.key, changed], ...many.map((k) => [k, mkIssue(k)])]);
  const q1 = { id: "q1", jql: "project = Q1", note: "n1", level: "minimal" };
  const q2 = { id: "q2", jql: "project = Q2", note: "n2", level: "complete" };
  const jira = jiraOver({ "project = Q1": [fx.key], "project = Q2": many }, world, (jql) => (isBatch(jql) && jql.includes("project = Q2") ? { issues: [] } : undefined));
  const store = fakeStore({ notes: { n1: [], n2: [] }, tickets: [rowOf(fx, "complete")] });
  await round(jira, store, [q1, q2]);
  const own = store.upserted.filter((u) => u.key === fx.key);
  assert.ok(own.length >= 1 && own.every((u) => u.own.parts.comments), "every upsert of the key is at complete");
});

test("a link that moved to another line after fetchLinks is rewritten in the same round (0ya8)", async () => {
  const store = fakeStore({ links: [{ line: "L1", page: "P1", key: "A-1", title: "A-1 old" }] });
  const index = store.lines.index;
  let split = false; // set while fetchLinks asks Jira, so after its read of the index
  store.lines.index = () => index().map((/** @type {any} */ e) => (split ? { ...e, line: "L2" } : e));
  /** @type {string[]} */ const rewritten = [];
  store.lines.rewrite = async (/** @type {string} */ line) => (rewritten.push(line), "written");
  await round(jiraOver({}, { "A-1": mkIssue("A-1") }, () => void (split = true)), store, []);
  assert.deepEqual(rewritten, ["L2"]);
});
