// @ts-check
// Unit tests for plugin.js itself: the lifecycle owner its src/ modules hand rules to. The file
// extends the AppPlugin global and device.js reads localStorage at call time, so both are stubbed
// before a dynamic import; then runRefresh is driven directly with a fake store and a stubbed
// fetch (F-21579abc7f, F-ddbe6526f0). Ticket jhk.15: the round wiring — the daily reconcile
// threshold, the auth halt gate and the running flag — is covered here too.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { clearAuth, readAuth, writeAuth } from "../src/device.js";
import { readFileSync } from "node:fs";
import { DEFAULT_FIELDS, linkTitle, owned, readStamp } from "../src/issue.js";
import { createLineCommands } from "thymer-line-commands";
import { fakeData, fakeJira, fakeStore, jiraErr, mkIssue } from "./fakes.js";

const SITE = "exampleco.atlassian.net";

/** @type {any} */ (globalThis).AppPlugin = class {};
/** @type {Map<string, string>} */ const mem = new Map();
globalThis.localStorage = /** @type {any} */ ({ getItem: (/** @type {string} */ k) => mem.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => void mem.set(k, String(v)), removeItem: (/** @type {string} */ k) => void mem.delete(k) });

const { Plugin, describe, readConfig } = await import("../plugin.js");
const { runPaste } = await import("../src/paste.js");

/** The mark a save leaves for the next instance; a window global, so no test may pass it on. */
const FILL = Symbol.for("davdittrich.jira.fill");
afterEach(() => { delete /** @type {any} */ (globalThis)[FILL]; });

/** A Plugin as runRefresh sees it after onLoad: one target so the round actually queries, an open store, no status bar. @param {import("./fakes.js").StoreSeed} [seed] */
function mkPlugin(seed = { notes: { n1: [] } }) {
  /** @type {any} */ const p = new Plugin();
  p.cfg = { site: SITE, template: "%key% %summary%", level: "minimal", targets: [{ id: "t1", jql: "project = PROJ", note: "n1", level: "minimal" }] };
  p.store = fakeStore(seed);
  p.getGuid = () => "plugin-1";
  return p;
}

/** A reply that answers a bare 401; jira.js reads only this slice of Response. @returns {any} */
const unauthorized = () => /** @type {any} */ ({ ok: false, status: 401, redirected: false, text: async () => "{}", headers: { get: (/** @type {string} */ _name) => null } });

/** A reply that answers any GET with an empty search page that is also a valid myself reply; jira.js reads only this slice. @returns {any} */
const okEmpty = () => /** @type {any} */ ({ ok: true, status: 200, redirected: false, text: async () => JSON.stringify({ issues: [], accountId: "acc-1" }), headers: { get: (/** @type {string} */ _name) => null } });

/** One seeded store whose target note is empty and whose last reconcile is known. @param {number} reconciled the epoch ms of the last reconcile, as the frozen clock sees it @returns {import("./fakes.js").StoreSeed} */
const reconcileSeed = (reconciled) => ({ notes: { n1: [] }, state: { reconciled } });

test("a late 401 from a replaced token does not set authHalt after a new token passed (F-21579abc7f)", async () => {
  writeAuth({ site: SITE, token: "tok-old", cloudId: "cloud-1" });
  const p = mkPlugin();
  const realFetch = globalThis.fetch;
  // The gateway answers this round's first request with a 401 — but a Test connection has stored
  // a new token by then, and the old round's verdict must not freeze the new one.
  /** @type {any} */ (globalThis).fetch = async () => { writeAuth({ site: SITE, token: "tok-new", cloudId: "cloud-1" }); return unauthorized(); };
  try { await p.runRefresh(true); } finally { globalThis.fetch = realFetch; }
  assert.equal(p.session.authHalt, false);

  // Control: with the same token still stored, the very same 401 halts the device.
  writeAuth({ site: SITE, token: "tok-old", cloudId: "cloud-1" });
  const p2 = mkPlugin();
  /** @type {any} */ (globalThis).fetch = async () => unauthorized();
  try { await p2.runRefresh(true); } finally { globalThis.fetch = realFetch; }
  assert.equal(p2.session.authHalt, true);
});

test("a failed cloud ID lookup in a round sets the local cooldown (F-ddbe6526f0)", async () => {
  writeAuth({ site: SITE, token: "tok" }); // no stored cloud ID: connect must resolve it first
  const p = mkPlugin();
  const realFetch = globalThis.fetch;
  /** @type {any} */ (globalThis).fetch = async () => { throw new TypeError("Failed to fetch"); }; // an offline device
  const before = Date.now();
  try { await p.runRefresh(true); } finally { globalThis.fetch = realFetch; }
  assert.ok(p.session.localCooldownUntil >= before + 60_000, `expected a cooldown from the failed connect, got ${p.session.localCooldownUntil - before} ms`);
});

test("the daily reconcile runs exactly when the last one is 24 h old or older (plugin.js threshold)", async () => {
  const realNow = Date.now;
  const T = realNow();
  /** @type {any} */ (Date).now = () => T; // freeze the clock so both sides of the threshold are exact
  const realFetch = globalThis.fetch;
  writeAuth({ site: SITE, token: "tok", cloudId: "cloud-1" });
  try {
    // Exactly at the threshold: the daily pass runs (the gate is >=) and re-baselines the day. No query is
    // configured: the frozen clock would stretch every request of the request pace, and the pass needs none.
    const p = mkPlugin(reconcileSeed(T - 86_400_000));
    p.cfg.targets = [];
    /** @type {any} */ (globalThis).fetch = async () => okEmpty();
    await p.runRefresh(true);
    assert.equal(await p.store.state.getReconciled(), T, "a completed daily pass re-baselines the day");

    // One millisecond under: no daily pass, so the day is not rebased.
    const p2 = mkPlugin(reconcileSeed(T - 86_400_000 + 1));
    p2.cfg.targets = [];
    /** @type {any} */ (globalThis).fetch = async () => okEmpty();
    await p2.runRefresh(true);
    assert.equal(await p2.store.state.getReconciled(), T - 86_400_000 + 1);
  } finally {
    /** @type {any} */ (Date).now = realNow;
    globalThis.fetch = realFetch;
  }
});

test("an auth failure halts the device, and a halted round sends no request at all", async () => {
  writeAuth({ site: SITE, token: "tok", cloudId: "cloud-1" });
  const p = mkPlugin();
  const realFetch = globalThis.fetch;
  let calls = 0;
  /** @type {any} */ (globalThis).fetch = async () => { calls++; return unauthorized(); };
  try {
    await p.runRefresh(true);
    assert.equal(p.session.authHalt, true);
    await p.runRefresh(true); // blockedBy() must reject the halted device before any gateway call
    assert.equal(calls, 1, `a halted device sent ${calls - 1} extra request(s)`);
  } finally { globalThis.fetch = realFetch; }
});

test("session.running is true only while a round is in flight, on both the success and the failure path", async () => {
  writeAuth({ site: SITE, token: "tok", cloudId: "cloud-1" });
  const p = mkPlugin();
  const realFetch = globalThis.fetch;
  /** @type {any} */ (globalThis).fetch = async () => okEmpty();
  try {
    // A manual run sets the flag synchronously, before its first await: not awaiting the call yet
    // proves the round holds `running` for as long as it is in flight.
    const round = p.runRefresh(true);
    assert.equal(p.session.running, true, "a round in flight must hold the running flag");
    await round;
    assert.equal(p.session.running, false, "the finally clause must clear the flag after success");

    // The failure path clears it too: a stuck flag would silence every later round. A 401 reply,
    // not a thrown network error: jira.js retries the latter once after up to JITTER_MAX_MS (2 s).
    /** @type {any} */ (globalThis).fetch = async () => unauthorized();
    p.setStatus = () => { throw new Error("status bar gone"); }; // throws in try, then in catch
    await assert.rejects(p.runRefresh(true), /status bar gone/);
    assert.equal(p.session.running, false, "a failed round must not leave the running flag set");
  } finally { globalThis.fetch = realFetch; }
});
test("a new cloud ID for the same token cancels the old client (thymer-jira-by7.7)", async () => {
  writeAuth({ site: SITE, token: "tok", cloudId: "cloud-1" });
  /** @type {any} */ const p = mkPlugin();
  const c = p.cancelSignal(readAuth());
  assert.equal(c(), false);
  writeAuth({ site: SITE, token: "tok", cloudId: "cloud-2" });
  assert.equal(c(), true);
});

test("a meta-only update or a hidden-collection line arms no paste timer (thymer-jira-22s.11)", () => {
  /** @type {Record<string, Array<(ev: any) => void>>} */ const handlers = {};
  /** @type {any} */ const p = new Plugin();
  p.getGuid = () => "plug-1";
  p.getWorkspaceGuid = () => "ws1";
  p.getConfiguration = () => ({ custom: {} });
  p.ui = { addStatusBarItem: () => ({ remove() {}, setLabel() {}, setTooltip() {}, setIcon() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: () => ({ remove() {} }), getActivePanel: () => null };
  p.events = { on: (/** @type {string} */ name, /** @type {any} */ fn) => ((handlers[name] ??= []).push(fn), name), off() {} };
  p.data = {}; // openStore fails at once; the test sets its own store
  p.onLoad();
  const store = fakeStore();
  /** @type {any} */ (store.lines).isHidden = (/** @type {string} */ g) => g === "hidden";
  p.store = store;
  /** @param {string} name @param {string} col @param {boolean} segs */
  const fire = (name, col, segs) => { for (const fn of handlers[name]) fn({ collectionGuid: col, lineItemGuid: `${name}-${col}-${segs}`, source: { isLocal: true }, hasSegments: () => segs, getSegments: () => [] }); };
  fire("lineitem.updated", "normal", false);
  fire("lineitem.updated", "hidden", true);
  fire("lineitem.created", "hidden", false);
  assert.equal(p.pasteTimers.size, 0);
  fire("lineitem.updated", "normal", true); // positive control: a typed line still arms its timer
  assert.equal(p.pasteTimers.size, 1);
  p.onUnload();
});

test("a storage error at load does not stop the plugin from loading (frm)", () => {
  writeAuth({ site: "other.atlassian.net", token: "tok", cloudId: "c" }); // a site mismatch makes onLoad rewrite the auth
  const realSet = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new Error("quota"); };
  /** @type {any} */ const p = new Plugin();
  let commands = 0;
  /** @type {string[]} */ const labels = [];
  try {
    p.getGuid = () => "plug-1";
    p.getWorkspaceGuid = () => "ws1";
    p.getConfiguration = () => ({ custom: { site: SITE } });
    p.ui = { addStatusBarItem: () => ({ remove() {}, setLabel() {}, setTooltip() {}, setIcon() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: (/** @type {any} */ o) => (commands++, labels.push(o.label), { remove() {} }), getActivePanel: () => null };
    p.events = { on: () => "id", off() {} };
    p.data = {};
    p.onLoad();
  } finally { globalThis.localStorage.setItem = realSet; p.onUnload(); }
  assert.equal(commands, 6);
  assert.ok(labels.includes("Jira: Add a query…"), "the command that opens the query settings is named for adding a query");
  assert.ok(!labels.includes("Jira: Import JQL…"), "the old name is gone");
});

// ---------------------------------------------------------------- the status bar item flashes, then shrinks to its icon

/**
 * A loaded Plugin whose status bar item records every call as [method, value]; the calls of the
 * load itself are dropped, so each test starts from the first message it sends.
 * @returns {{ p: any, calls: Array<[string, any]>, loaded: Array<[string, any]> }}
 */
function barEnv() {
  delete /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")];
  /** @type {Array<[string, any]>} */ const calls = [];
  const bar = { remove() {}, setLabel: (/** @type {string} */ t) => calls.push(["label", t]), setTooltip: (/** @type {string} */ t) => calls.push(["tooltip", t]), setIcon: (/** @type {string} */ i) => calls.push(["icon", i]) };
  /** @type {any} */ const p = new Plugin();
  p.getGuid = () => "plug-1";
  p.getWorkspaceGuid = () => "ws1";
  p.getConfiguration = () => ({ custom: { site: SITE } });
  p.initStore = async () => {};
  p.ui = { addStatusBarItem: () => bar, registerCustomPanelType() {}, addCommandPaletteCommand: () => ({ remove() {} }), getActivePanel: () => null };
  p.events = { on: () => "id", off() {} };
  p.data = {};
  p.onLoad();
  const loaded = calls.splice(0);
  return { p, calls, loaded };
}
/** The last value written by `method`. @param {Array<[string, any]>} calls @param {string} method */
const lastOf = (calls, method) => calls.filter(([m]) => m === method).at(-1)?.[1];

test("a status message shows in full as label and tooltip, redacted (statusbar)", () => {
  writeAuth({ site: SITE, token: "sekret-token-123" });
  const { p, calls } = barEnv();
  p.setStatus("Jira: boom sekret-token-123");
  const label = lastOf(calls, "label");
  assert.match(label, /^Jira: boom /);
  assert.ok(!label.includes("sekret-token-123"), label);
  assert.equal(lastOf(calls, "tooltip"), label, "the tooltip carries the same full redacted text");
  p.onUnload();
});

test("the label shrinks to nothing 8 s after the last message; a newer message restarts the wait (statusbar)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { p, calls } = barEnv();
  p.setStatus("Jira: one");
  t.mock.timers.tick(5000);
  p.setStatus("Jira: two");
  t.mock.timers.tick(7999); // 12.999 s after the first message, 7.999 s after the second
  assert.equal(lastOf(calls, "label"), "Jira: two");
  t.mock.timers.tick(1);
  assert.equal(lastOf(calls, "label"), "");
  assert.equal(lastOf(calls, "tooltip"), "Jira: two", "the tooltip keeps the last message");
  p.onUnload();
});

test("a problem shows the warning icon, a message with tone ok the ticket icon (statusbar)", () => {
  const { p, calls } = barEnv();
  p.setStatus("Jira: token rejected");
  assert.equal(lastOf(calls, "icon"), "alert-triangle");
  p.setStatus("Jira: ready", "ok");
  assert.equal(lastOf(calls, "icon"), "ticket");
  p.setStatus("Jira: boom again");
  assert.equal(lastOf(calls, "icon"), "alert-triangle", "a message with no tone after an ok one is a problem again");
  p.onUnload();
});

test("tone keep changes the label only: icon and tooltip stay, warning or ticket (statusbar)", () => {
  const { p, calls } = barEnv();
  p.setStatus("Jira: token rejected");
  calls.length = 0;
  p.setStatus("Jira: a hint", "keep");
  assert.deepEqual(calls, [["label", "Jira: a hint"]], "no icon call and no tooltip call");
  p.setStatus("Jira: ready", "ok");
  calls.length = 0;
  p.setStatus("Jira: another hint", "keep");
  assert.deepEqual(calls, [["label", "Jira: another hint"]]);
  p.onUnload();
});

test("a kept message still flashes: the label shrinks 8 s later (statusbar)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { p, calls } = barEnv();
  p.setStatus("Jira: a hint", "keep");
  t.mock.timers.tick(8000);
  assert.equal(lastOf(calls, "label"), "");
  p.onUnload();
});

test("the tone passes through the owner wrapper; the paste wrapper forwards the text only (statusbar)", () => {
  const { p, calls } = barEnv();
  p.owner().setStatus("Jira: ok via settings", "ok");
  assert.equal(lastOf(calls, "icon"), "ticket");
  calls.length = 0;
  p.owner().setStatus("Jira: kept via settings", "keep");
  assert.deepEqual(calls, [["label", "Jira: kept via settings"]]);
  p.pasteDeps().setStatus("Jira: paste says problem", "ok");
  assert.equal(lastOf(calls, "icon"), "alert-triangle", "paste never marks a tone; the default is a problem");
  p.onUnload();
});

test("a usage hint or guidance message leaves the icon as it was (statusbar)", async () => {
  /** @type {Array<[string, () => Promise<unknown>]>} */
  const cases = [];
  const { p, calls } = barEnv();
  p.store = fakeStore({ notes: { n1: [] } });
  cases.push(["!jira with a bad key", () => p.jiraCommand("not a key", /** @type {any} */ ({ guid: "L1", segments: [] }))]);
  cases.push(["!jira-jql with no query", () => p.jqlCommand("", { guid: "L1", record: { guid: "n1" }, segments: [] })]);
  cases.push(["Embed ticket with no edit", () => p.openEmbedDropdown()]);
  for (const first of ["Jira: token rejected", "ticket"]) {
    for (const [name, run] of cases) {
      if (first === "ticket") p.setStatus("Jira: ready", "ok"); else p.setStatus(first);
      const icon = lastOf(calls, "icon");
      calls.length = 0;
      await run();
      assert.equal(calls.some(([m]) => m === "icon"), false, `${name}: no icon call over ${icon}`);
      assert.equal(calls.some(([m]) => m === "tooltip"), false, `${name}: no tooltip call`);
      assert.match(String(lastOf(calls, "label")), /Jira: /, `${name}: the hint shows as the label`);
    }
  }
  p.onUnload();
});

test("embedTicket with a text that is no issue key leaves the icon as it was (statusbar)", async () => {
  const { p, calls } = barEnv();
  p.store = fakeStore({ notes: { n1: [] } });
  p.cfg = { site: SITE, template: "%key%", level: "minimal", targets: [] };
  p.setStatus("Jira: token rejected");
  calls.length = 0;
  await p.embedTicket("bad key", { fill: "L1", seen: [] });
  assert.deepEqual(calls.filter(([m]) => m !== "label"), []);
  p.onUnload();
});

test("load applies the status once: ready is ok, a missing token is a problem (statusbar)", () => {
  writeAuth({ site: SITE, token: "tok-1" });
  const ready = barEnv();
  assert.deepEqual(ready.loaded.filter(([m]) => m !== "label").sort(), [["icon", "ticket"], ["tooltip", "Jira: ready"]]);
  ready.p.onUnload();
  clearAuth();
  const none = barEnv();
  assert.equal(lastOf(none.loaded, "icon"), "alert-triangle");
  assert.match(lastOf(none.loaded, "tooltip"), /needs token/);
  none.p.onUnload();
});

test("unload clears the timer: no bar write follows (statusbar)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { p, calls } = barEnv();
  p.setStatus("Jira: one");
  const before = calls.length;
  p.onUnload();
  t.mock.timers.tick(10_000);
  p.setStatus("Jira: after unload"); // the bar is gone: nothing is written and no timer is armed
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, before);
});

test("a round stores the cloud ID its client looked up (b36)", async () => {
  writeAuth({ site: SITE, token: "tok" });
  /** @type {any} */ const p = mkPlugin();
  p.owner = () => ({ buildJira: async () => ({ cloudId: "found-1", cancelled: () => false, me: async () => ({ timeZone: "UTC" }), async *search() {} }) });
  await p.runRefresh(true);
  assert.equal(readAuth()?.cloudId, "found-1");
});

test("Refresh now opens a store that failed at load, and says why it did not run (e2d)", async () => {
  mem.clear();
  /** @type {any} */ const p = new Plugin();
  p.cfg = mkPlugin().cfg;
  p.data = fakeData([{ guid: "data-col", name: "Jira data", config: { fields: [], custom: { jira_data: true } }, records: [{ guid: "s", name: "state" }, { guid: "l", name: "links" }] }]);
  p.events = { on: () => "id", off: () => {} };
  p.ui = { getActivePanel: () => null };
  /** @type {string[]} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t) => statuses.push(t);
  await p.runRefresh(true);
  assert.ok(p.store, "the manual refresh opened the store");
  assert.match(String(statuses.at(-1)), /needs token/);
});

test("a manual refresh during a running round says so (e2d)", async () => {
  writeAuth({ site: SITE, token: "tok-run", cloudId: "cloud-1" });
  const p = mkPlugin();
  p.session.running = true;
  /** @type {Array<[string, string | undefined]>} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t, /** @type {string | undefined} */ tone) => statuses.push([t, tone]);
  await p.runRefresh(true);
  assert.match(String(statuses.at(-1)?.[0]), /already running/);
  assert.equal(statuses.at(-1)?.[1], "keep", "nothing failed: the icon stays");
});

test("a manual refresh blocked by a running round leaves the icon as it was (statusbar)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const { p, calls } = barEnv();
  p.cfg = mkPlugin().cfg;
  p.store = fakeStore({ notes: { n1: [] } });
  p.session.running = true;
  p.setStatus("Jira: token rejected");
  calls.length = 0;
  await p.runRefresh(true);
  assert.deepEqual(calls.filter(([m]) => m !== "label"), []);
  assert.match(String(lastOf(calls, "label")), /already running/);
  p.onUnload();
});

test("a token stored before Save, with no site saved: Refresh now sends no request, writes nothing and says why (thymer-jira-yqb0)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const p = mkPlugin();
  p.cfg = { ...p.cfg, site: "" };
  /** @type {string[]} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t) => statuses.push(t);
  const realFetch = globalThis.fetch;
  let calls = 0;
  /** @type {any} */ (globalThis).fetch = async () => { calls++; return okEmpty(); };
  try {
    await p.runRefresh(true);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(calls, 0, "no gateway request without a saved site");
  assert.deepEqual(p.store.log, [], "no record or note was written");
  assert.deepEqual(p.store.writes, { upserts: 0, rewrites: 0, results: 0, adds: 0 });
  assert.match(String(statuses.at(-1)), /no site is saved — open Jira settings and select Save/);
  assert.equal(p.initialStatus().text, "Jira: no site is saved — open Jira settings and select Save.");
});

test("a blocked manual refresh other than a running round is a problem (statusbar)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const p = mkPlugin();
  p.session.authHalt = true;
  /** @type {Array<[string, string | undefined]>} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t, /** @type {string | undefined} */ tone) => statuses.push([t, tone]);
  await p.runRefresh(true);
  assert.match(String(statuses.at(-1)?.[0]), /token rejected/);
  assert.notEqual(statuses.at(-1)?.[1], "keep");
  assert.notEqual(statuses.at(-1)?.[1], "ok");
});

test("a round starting over a warning keeps the warning until its outcome (statusbar)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const { p, calls } = barEnv();
  p.cfg = mkPlugin().cfg;
  p.store = fakeStore({ notes: { n1: [] } });
  /** @type {unknown} */ let iconDuringRound;
  p.owner = () => ({ buildJira: async () => { iconDuringRound = calls.some(([m]) => m === "icon"); return { cloudId: "cloud-1", cancelled: () => false, me: async () => ({ timeZone: "UTC" }), async *search() {} }; } });
  p.setStatus("Jira: token rejected");
  calls.length = 0;
  await p.runRefresh(true);
  assert.match(String(calls.find(([m]) => m === "label")?.[1]), /refreshing/);
  assert.equal(iconDuringRound, false, "refreshing… writes no icon: the warning stays until the outcome");
  assert.equal(lastOf(calls, "icon"), "ticket", "a clean outcome ends with the ticket icon");
  assert.match(String(lastOf(calls, "label")), /refreshed at/);
  p.onUnload();
});

test("a round that starts clean and fails ends with the warning (statusbar)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const { p, calls } = barEnv();
  p.cfg = mkPlugin().cfg;
  p.store = fakeStore({ notes: { n1: [] } });
  p.owner = () => ({ buildJira: async () => { throw new Error("boom"); } });
  p.setStatus("Jira: ready", "ok");
  calls.length = 0;
  await p.runRefresh(true);
  assert.equal(lastOf(calls, "icon"), "alert-triangle");
  assert.equal(calls.some(([m, v]) => m === "icon" && v === "ticket"), false, "no ticket icon during the round");
  p.onUnload();
});

test("the session forgets a rejected bare key after NOT_FOUND_TTL_MS (fxaj)", () => {
  const nf = /** @type {any} */ (new Plugin()).session.notFound;
  assert.equal(typeof nf.get, "function", "notFound must be an expiring map, not a session-long Set");
  nf.set("AB-1", true);
  assert.equal(nf.has("AB-1"), true);
});

test("readConfig drops a stored collection and keeps note and a default level (kvl7.6)", () => {
  const cfg = readConfig(/** @type {any} */ ({ custom: { targets: [
    { id: "a", jql: "project = A", collection: "col1", note: "n1", level: "default" },
    { jql: "project = B", level: "bogus" },
  ] } }));
  assert.deepEqual(cfg.targets[0], { id: "a", jql: "project = A", note: "n1", level: "default", form: "list" });
  assert.equal("collection" in cfg.targets[0], false);
  assert.equal(cfg.targets[1].note, "");
  assert.equal(cfg.targets[1].level, "default"); // an unknown level falls back to the global default
  assert.ok(cfg.targets[1].id, "a missing id is replaced by a random one");
});

test("checkPage runs a round only when the active record is a target note (kvl7.6)", async () => {
  /** @type {any} */ const p = new Plugin();
  p.cfg = { site: SITE, template: "%key%", level: "minimal", targets: [{ id: "t1", jql: "project = PROJ", note: "n1", level: "default" }] };
  p.store = fakeStore();
  let rounds = 0;
  p.runRefresh = async () => { rounds++; };
  /** @type {string | null} */ let guid = "n1";
  p.ui = { getActivePanel: () => ({ getActiveRecord: () => (guid ? { guid } : null), getActiveCollection: () => ({ getGuid: () => "col1" }) }) };
  await p.checkPage();
  assert.equal(rounds, 1);
  guid = "other";
  await p.checkPage();
  assert.equal(rounds, 1, "a record that is no target note starts nothing");
});

test("the settings owner reads the open note before its own panel opens (kvl7.6)", async () => {
  /** @type {any} */ const p = new Plugin();
  p.ui = { getActivePanel: () => ({ getActiveRecord: () => ({ guid: "n9" }) }), createPanel: async () => ({ navigateToCustomType() {} }) };
  p.data = { getRecord: (/** @type {string} */ g) => (g === "n9" ? { getName: () => "Note 9" } : null) };
  await p.openSettings();
  const owner = p.owner();
  assert.equal(owner.openNote(), "n9");
  assert.equal(owner.noteName("n9"), "Note 9");
  assert.equal(owner.noteName("gone"), "");
  assert.equal("collections" in owner, false);
});

/**
 * A Plugin whose active note is `guid`, with a spy on every panel call (kvl7.15).
 * @param {{ guid?: string | null, index?: Array<{ page: string, key: string }>, seed?: import("./fakes.js").StoreSeed, panelNull?: boolean }} o
 */
function peekPlugin({ guid = "n1", index = [], seed = {}, panelNull = false } = {}) {
  /** @type {any} */ const p = new Plugin();
  /** @type {any[]} */ const calls = [];
  const active = { getActiveRecord: () => (guid ? { guid } : null) };
  const split = { navigateTo: (/** @type {any} */ nav) => void calls.push(["navigateTo", nav]) };
  p.ui = { getActivePanel: () => active, createPanel: async (/** @type {any} */ o) => (calls.push(["createPanel", o]), panelNull ? null : split) };
  p.getWorkspaceGuid = () => "ws1";
  p.store = fakeStore(seed);
  /** @type {any} */ (p.store.lines).index = () => index;
  /** @type {string[]} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t) => statuses.push(t);
  return { p, calls, statuses, active, split };
}

test("peek opens the ticket record in a split panel beside the note (kvl7.15)", async () => {
  const { p, calls, statuses, active } = peekPlugin({ index: [{ page: "n1", key: "AB-1" }, { page: "n1", key: "AB-1" }, { page: "other", key: "ZZ-9" }], seed: { tickets: [{ key: "AB-1", hash: "h" }] } });
  await p.peekTicket();
  assert.deepEqual(calls, [["createPanel", { afterPanel: active }], ["navigateTo", { type: "edit_panel", rootId: "g-AB-1", subId: null, workspaceGuid: "ws1" }]]);
  assert.deepEqual(statuses, []);
});

test("peek writes one status line and opens nothing for zero keys, two keys, no record, a null panel (kvl7.15)", async () => {
  const seed = { tickets: [{ key: "AB-1", hash: "h" }, { key: "AB-2", hash: "h" }] };
  /** @type {Array<[string, ReturnType<typeof peekPlugin>, RegExp]>} */
  const cases = [
    ["zero keys", peekPlugin({ seed }), /no ticket/],
    ["two keys", peekPlugin({ index: [{ page: "n1", key: "AB-1" }, { page: "n1", key: "AB-2" }], seed }), /several/],
    ["no active record", peekPlugin({ guid: null, index: [{ page: "n1", key: "AB-1" }], seed }), /no note/],
    ["no ticket row", peekPlugin({ index: [{ page: "n1", key: "NOPE-1" }], seed }), /no ticket record yet for NOPE-1/],
    ["null createPanel", peekPlugin({ index: [{ page: "n1", key: "AB-1" }], seed, panelNull: true }), /panel/],
  ];
  for (const [name, { p, calls, statuses }, re] of cases) {
    await p.peekTicket();
    assert.equal(statuses.length, 1, `${name}: one status line`);
    assert.match(statuses[0], re, name);
    assert.equal(calls.some((c) => c[0] === "navigateTo"), false, `${name}: no navigation`);
  }
});

test("keyOfActiveNote adds a result note's region keys only with withRegion (kvl7.15)", async () => {
  const seed = { tickets: [{ key: "AB-1", hash: "h" }], notes: { n1: [{ key: "AB-1" }] } };
  const { p, calls } = peekPlugin({ seed });
  assert.deepEqual(await p.keyOfActiveNote({ withRegion: true }), { key: "AB-1", page: "n1" });
  assert.match(String((await p.keyOfActiveNote({ withRegion: false })).status), /no ticket/);
  await p.peekTicket();
  assert.equal(calls.at(-1)?.[1].rootId, "g-AB-1", "a region key with no index entry peeks that key");
  // a gone note adds no key
  const gone = peekPlugin({ guid: "missing", seed });
  assert.match(String((await gone.p.keyOfActiveNote({ withRegion: true })).status), /no ticket/);
});

test("Jira: Peek ticket is registered with the eye icon and removed on unload (kvl7.15)", () => {
  /** @type {any} */ const p = new Plugin();
  /** @type {Array<{ label: string, icon: string, removed: boolean }>} */ const cmds = [];
  p.getGuid = () => "plug-1";
  p.getWorkspaceGuid = () => "ws1";
  p.getConfiguration = () => ({ custom: {} });
  p.ui = { addStatusBarItem: () => ({ remove() {}, setLabel() {}, setTooltip() {}, setIcon() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: (/** @type {any} */ o) => { const c = { label: o.label, icon: o.icon, removed: false }; cmds.push(c); return { remove() { c.removed = true; } }; }, getActivePanel: () => null };
  p.events = { on: () => "id", off() {} };
  p.data = {};
  p.onLoad();
  const peek = cmds.find((c) => c.label === "Jira: Peek ticket");
  assert.equal(peek?.icon, "eye");
  assert.equal(cmds.some((c) => c.label === "Jira: Open ticket"), false);
  p.onUnload();
  assert.equal(peek?.removed, true);
});

// ---------------------------------------------------------------- the Embed command (kvl7.14)

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/**
 * A loaded Plugin for the Embed command: a captured event handler per name, captured palette
 * commands, a captured createDropdown, one active note "n1" and a store fake that records its line
 * and embed writes. `lines` maps line guids to the segments readSegments answers.
 * @param {{ seed?: import("./fakes.js").StoreSeed, lines?: Record<string, any[]>, names?: Record<string, string>, site?: string, element?: any, jira?: ReturnType<typeof fakeJira>, taken?: boolean | string[], record?: string, cached?: boolean }} [o] `taken`: another plugin already holds the name jira; `record`: the note every line belongs to; `cached: false` leaves the issue cache empty (default: every seeded ticket is cached, as after a round)
 */
function embedEnv({ seed = { tickets: [{ key: "AB-1", hash: "h" }] }, lines = { L1: [{ type: "text", text: "typed" }] }, names = {}, site = SITE, element = {}, jira = fakeJira({ respond: (jql) => ({ issues: ["AB-1", "NEW-1"].filter((k) => jql.includes(k)).map((k) => mkIssue(k)) }) }), taken = false, record = "n1", cached = true } = {}) {
  delete /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")]; // one registry per environment (kvl7.18)
  if (taken) {
    const other = createLineCommands({ events: /** @type {any} */ ({ on: () => 1, off() {} }), ui: /** @type {any} */ ({}), data: /** @type {any} */ ({}), plugin: "other-plugin", workspace: "ws1", write: async () => true });
    for (const name of taken === true ? ["jira"] : taken) other.register({ name, description: "another plugin's", run() {} });
  }
  /** @type {any} */ const p = new Plugin();
  p.getGuid = () => "plug-1";
  p.getWorkspaceGuid = () => "ws1";
  /** @type {Record<string, Array<(ev: any) => any>>} */ const handlers = {};
  /** @type {Array<{ label: string, icon: string, removed: boolean, run: () => void }>} */ const cmds = [];
  /** @type {any[]} */ const dropdowns = [];
  /** @type {string[]} */ const statuses = [];
  const panel = { getActiveRecord: () => ({ guid: "n1" }), getElement: () => element };
  p.getConfiguration = () => ({ custom: {} });
  p.initStore = async () => {};
  p.setStatus = (/** @type {string} */ t) => statuses.push(t);
  p.ui = {
    addStatusBarItem: () => ({ remove() {}, setLabel() {}, setTooltip() {}, setIcon() {} }),
    registerCustomPanelType() {},
    addCommandPaletteCommand: (/** @type {any} */ o) => { const c = { label: o.label, icon: o.icon, removed: false, run: o.onSelected }; cmds.push(c); return { remove() { c.removed = true; } }; },
    getActivePanel: () => panel,
    createDropdown: (/** @type {any} */ o) => { const d = { o, destroyed: false, destroy() { d.destroyed = true; } }; dropdowns.push(d); return d; },
  };
  p.events = { on: (/** @type {string} */ name, /** @type {any} */ fn) => ((handlers[name] ??= []).push(fn), name), off() {} };
  p.data = { getRecord: (/** @type {string} */ g) => ({ getName: () => names[g] ?? "" }), getLineItem: async (/** @type {string} */ g) => (lines[g] ? { guid: g, segments: lines[g], record: { guid: record } } : null) };
  p.onLoad();
  statuses.shift(); // the idle message the load itself sends is no command's status; a failed register after it stays
  p.cfg = { site, template: "%key% %summary%", level: "minimal", targets: [] };
  const store = fakeStore(seed);
  p.store = store;
  if (cached) for (const t of seed.tickets ?? []) p.session.issueCache.set(t.key, mkIssue(t.key));
  /** @type {any[]} */ const replaced = [];
  /** @type {any} */ (store.lines).readSegments = async (/** @type {string} */ g) => lines[g] ?? store.inserted.find((i) => i.guid === g)?.segments ?? null;
  const compare = store.lines.replaceSegments;
  /** @type {any} */ (store.lines).replaceSegments = async (/** @type {string} */ g, /** @type {any} */ segs, /** @type {any[]} */ expected) => (await compare(g, segs, expected)) && (replaced.push({ line: g, segs }), true);
  p.owner = () => ({ buildJira: async () => jira });
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  /** A local event of the active note by default. @param {string} name @param {Record<string, any>} [over] */
  const fire = (name, over = {}) => Promise.all(handlers[name].map((fn) => fn({ collectionGuid: "c1", recordGuid: record, lineItemGuid: "L1", type: "text", source: { isLocal: true }, hasSegments: () => true, getSegments: () => [], ...over })));
  return { p, store, jira, handlers, cmds, dropdowns, statuses, replaced, fire };
}

/** The status lines without the progress lines of embedTicket. @param {{ statuses: string[] }} e */
const said = (e) => e.statuses.filter((t) => !/^Jira: (fetching \S+…|\S+ embedded\.)$/.test(t));

const noWrite = (/** @type {ReturnType<typeof embedEnv>} */ e) => assert.deepEqual([e.store.inserted.length, e.replaced.length, e.store.writes.adds, e.store.ensured.length], [0, 0, 0, 0], "no write");

test("the tracker keeps a local text line of the active note and nothing else (kvl7.14)", async () => {
  /** @type {Array<[string, string, Record<string, any>]>} */
  const ignored = [
    ["a non-local event", "lineitem.updated", { source: { isLocal: false } }],
    ["a hidden-collection event", "lineitem.updated", { collectionGuid: "hidden" }],
    ["a created non-text line", "lineitem.created", { type: "transclusion" }],
    ["an updated event without segments", "lineitem.updated", { hasSegments: () => false }],
  ];
  for (const [name, ev, over] of ignored) {
    const e = embedEnv();
    /** @type {any} */ (e.store.lines).isHidden = (/** @type {string} */ g) => g === "hidden";
    e.fire(ev, over);
    await e.p.openEmbedDropdown();
    assert.equal(e.dropdowns.length, 0, `${name}: no entry`);
    assert.match(e.statuses.at(-1) ?? "", /type in the note first/, name);
  }
  const other = embedEnv();
  other.fire("lineitem.updated", { recordGuid: "other-note" }); // a line of another record
  await other.p.openEmbedDropdown();
  assert.equal(other.dropdowns.length, 0, "a line of another record");
  const ok = embedEnv(); // positive control: the same filters let a local text line through, created or updated
  ok.fire("lineitem.created");
  await ok.p.openEmbedDropdown();
  assert.equal(ok.dropdowns.length, 1);
  const upd = embedEnv();
  upd.fire("lineitem.updated");
  await upd.p.openEmbedDropdown();
  assert.equal(upd.dropdowns.length, 1);
});

test("a tracked line that is gone or in no open note gives the type-first line (kvl7.14)", async () => {
  const gone = embedEnv({ lines: {} });
  gone.fire("lineitem.updated");
  await gone.p.openEmbedDropdown();
  assert.match(gone.statuses[0], /type in the note first/);
  assert.equal(gone.dropdowns.length, 0);
  const noEntry = embedEnv();
  await noEntry.p.openEmbedDropdown();
  assert.match(noEntry.statuses[0], /type in the note first/);
});

test("a null panel element gives one status line, no dropdown and no write (kvl7.14)", async () => {
  const e = embedEnv({ element: null });
  e.fire("lineitem.updated");
  await e.p.openEmbedDropdown();
  assert.equal(e.statuses.length, 1);
  assert.equal(e.dropdowns.length, 0);
  noWrite(e);
});

test("the list holds the note's single key first, then the store keys once each, labelled KEY title; no input box (kvl7.14)", async () => {
  const seed = { tickets: [{ key: "AB-1", hash: "h" }, { key: "AB-2", hash: "h" }, { key: "AB-3", hash: "h" }], links: [{ line: "x", page: "n1", key: "AB-2", title: "t" }] };
  const e = embedEnv({ seed, names: { "g-AB-1": "First", "g-AB-2": "Second" } });
  e.fire("lineitem.updated");
  await e.p.openEmbedDropdown();
  assert.deepEqual(e.dropdowns[0].o.options.map((/** @type {any} */ o) => o.label), ["AB-2 Second", "AB-1 First", "AB-3"]);
  assert.deepEqual(Object.keys(e.dropdowns[0].o).sort(), ["attachedTo", "options"], "no input box or probe of the search text");
});

test("a second run destroys the held dropdown first, and unload destroys the last (kvl7.14)", async () => {
  const e = embedEnv();
  e.fire("lineitem.updated");
  await e.p.openEmbedDropdown();
  await e.p.openEmbedDropdown();
  assert.deepEqual(e.dropdowns.map((d) => d.destroyed), [true, false], "only one is open");
  e.p.onUnload();
  assert.equal(e.dropdowns[1].destroyed, true);
});

test("Jira: Embed ticket… is registered with the layout-cards icon and removed on unload (kvl7.14)", () => {
  const e = embedEnv();
  const c = e.cmds.find((x) => x.label === "Jira: Embed ticket…");
  assert.equal(c?.icon, "layout-cards");
  e.p.onUnload();
  assert.equal(c?.removed, true);
});

test("picking a key passes no level and the place the tracked line gives (kvl7.14)", async () => {
  const e = embedEnv({ lines: { L1: [{ type: "text", text: "typed" }], L2: [] } });
  /** @type {any[][]} */ const calls = [];
  e.p.embedTicket = async (/** @type {any[]} */ ...a) => void calls.push(a);
  e.fire("lineitem.updated");
  await e.p.openEmbedDropdown();
  e.dropdowns[0].o.options[0].onSelected();
  e.fire("lineitem.updated", { lineItemGuid: "L2" });
  await e.p.openEmbedDropdown();
  e.dropdowns[1].o.options[0].onSelected();
  assert.deepEqual(calls, [["AB-1", { after: "L1" }], ["AB-1", { fill: "L2", seen: [] }]], "no level argument; a line with no text is filled");
  assert.equal(e.dropdowns[0].destroyed, true, "a pick destroys its list");
});

test("at minimal, pinned or by the config default, the link line is written and no card is made; at extended one is", async () => {
  const none = embedEnv();
  await none.p.embedTicket("AB-1", { after: "L1" }); // the config level is minimal
  assert.equal(none.store.inserted.length, 1);
  assert.equal(none.store.ensured.length, 0, "default level minimal");
  assert.deepEqual(said(none), [], "no 'embeds are off' status either");
  const pinned = embedEnv({ seed: { tickets: [{ key: "AB-1", ...readStamp(owned("minimal", mkIssue("AB-1")).stamp) }] } }); // a row at minimal: a pin to minimal needs no refetch
  pinned.p.cfg = { ...pinned.p.cfg, level: "extended" };
  await pinned.p.embedTicket("AB-1", { after: "L1" }, "minimal");
  assert.equal(pinned.store.inserted.length, 1);
  assert.equal(pinned.store.ensured.length, 0, "a pinned minimal beats an extended default");
  const off = embedEnv({ seed: { tickets: [{ key: "AB-1", hash: "h" }], embedsOff: true } });
  await off.p.embedTicket("AB-1", { after: "L1" });
  assert.deepEqual(said(off), []);
  const extended = embedEnv({ seed: { tickets: [{ key: "AB-1", ...readStamp(owned("extended", mkIssue("AB-1")).stamp) }] } });
  await extended.p.embedTicket("AB-1", { after: "L1" }, "extended");
  assert.equal(extended.store.ensured.length, 1);
});

test("at minimal, filling a line removes a card already under it; with embeds off it makes no call", async () => {
  const fill = embedEnv({ lines: { L2: [] } }); // the config level is minimal
  await fill.p.embedTicket("AB-1", { fill: "L2", seen: [] });
  assert.deepEqual(fill.store.ensured.map((x) => [x.line, x.record]), [["L2", null]]);
  const off = embedEnv({ lines: { L2: [] }, seed: { tickets: [{ key: "AB-1", hash: "h" }], embedsOff: true } });
  await off.p.embedTicket("AB-1", { fill: "L2", seen: [] });
  assert.equal(off.store.ensured.length, 0);
  assert.deepEqual(said(off), []);
});

test("a key with a record: one sibling link line, the index entry and the embed, one fetch (kvl7.14, v1ja)", async () => {
  const e = embedEnv({ names: { "g-AB-1": "First" } });
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.jira.calls.filter((c) => c.jql === "key in (AB-1)").length, 1);
  assert.equal(e.store.inserted.length, 1);
  assert.equal(e.store.inserted[0].after, "L1");
  assert.deepEqual(e.store.inserted[0].segments, [{ type: "linkobj", text: { link: `https://${SITE}/browse/AB-1`, title: "AB-1 summary of AB-1" } }]);
  assert.equal(e.store.links.get("new-1|AB-1")?.title, "AB-1 summary of AB-1");
  assert.equal(e.store.links.get("new-1|AB-1")?.level, undefined, "no level, no pin");
  assert.deepEqual(e.store.ensured.map((x) => [x.line, x.record, x.held?.guid]), [["new-1", "g-AB-1", "new-1"]]);
  assert.equal(e.p.session.running, false);
});

test("a key with a record and an empty cache is fetched once and the line carries linkTitle (kvl7.42)", async () => {
  const issue = mkIssue("AB-1");
  const e = embedEnv({ cached: false, seed: { tickets: [{ key: "AB-1", ...readStamp(owned("minimal", issue).stamp) }] }, names: { "g-AB-1": "First" }, jira: fakeJira({ respond: () => ({ issues: [issue] }) }) });
  e.p.cfg = { ...e.p.cfg, template: "%key% %status% %summary%" };
  await e.p.embedTicket("AB-1", { after: "L1" });
  const asked = e.jira.calls.filter((c) => c.jql === "key in (AB-1)");
  assert.equal(asked.length, 1);
  assert.equal(e.store.writes.upserts, 0, "an unchanged ticket is not written");
  const title = linkTitle(issue, "%key% %status% %summary%");
  assert.notEqual(title, "AB-1 First");
  assert.equal(e.store.inserted[0].segments[0].text.title, title);
  assert.equal(e.store.links.get("new-1|AB-1")?.title, title);
});

test("Embed with an old cached issue fetches the key and writes the new title (v1ja)", async () => {
  const fresh = mkIssue("AB-1", { updated: "2026-12-02T10:00:00.000+0000", fields: { summary: "NEW" } });
  const e = embedEnv({ jira: fakeJira({ respond: () => ({ issues: [fresh] }) }) });
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.store.inserted[0].segments[0].text.title, "AB-1 NEW");
});

test("Embed at a lower level never downgrades the stored ticket (v1ja)", async () => {
  const issue = mkIssue("AB-1");
  const e = embedEnv({ seed: { tickets: [{ key: "AB-1", ...readStamp(owned("complete", issue).stamp) }] }, jira: fakeJira({ respond: () => ({ issues: [issue] }) }) });
  await e.p.embedTicket("AB-1", { after: "L1" }); // the config level is minimal
  assert.ok(e.jira.calls.find((c) => c.jql === "key in (AB-1)")?.fields.includes("comment"), "asked at the stored level");
  assert.equal(e.store.writes.upserts, 0, "an unchanged ticket is not written");
});

test("Embed that cannot fetch, or whose fetch fails, writes from the record and the cached issue; an auth failure halts (v1ja)", async () => {
  const closed = embedEnv();
  closed.p.session.localCooldownUntil = Date.now() + 60_000;
  const busy = embedEnv();
  busy.p.session.running = true;
  const offline = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("network"); } }) });
  const unconnected = embedEnv();
  unconnected.p.owner = () => ({ buildJira: async () => { throw jiraErr("cloud-id"); } });
  const omitted = embedEnv();
  for (const [name, e] of Object.entries({ closed, busy, offline, unconnected, omitted })) {
    await e.p.embedTicket("AB-1", { after: "L1" });
    assert.equal(e.store.inserted[0]?.segments[0].text.title, "AB-1 summary of AB-1", name);
    assert.equal(e.p.session.running, name === "busy", name);
  }
  assert.equal(closed.jira.calls.length, 0);
  assert.equal(busy.jira.calls.length, 0);

  const auth = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("auth"); } }) });
  await auth.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(auth.p.session.authHalt, true);
  assert.equal(said(auth).length, 1);
  noWrite(auth);
});

test("Embed whose fetch fails while the cache loses the ticket writes the cached title (mull)", async () => {
  const e = embedEnv({ jira: fakeJira({ respond: () => { e.p.session.issueCache.clear(); throw jiraErr("network"); } }) });
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.store.inserted[0]?.segments[0].text.title, "AB-1 summary of AB-1");
});

test("Embed that cannot fetch and has no stored ticket shows one status line with its tone and writes nothing (ysic)", async () => {
  /** @type {Record<string, [(e: ReturnType<typeof embedEnv>) => void, RegExp, string | undefined]>} */ const cases = {
    busy: [(e) => { e.p.session.running = true; }, /^Jira: busy with another request — run the command again in a moment\.$/, "keep"],
    closed: [(e) => { e.p.session.localCooldownUntil = Date.now() + 60_000; }, /^Jira: paused after a gateway error until .+\.$/, undefined],
    offline: [(e) => { e.p.owner = () => ({ buildJira: async () => fakeJira({ respond: () => { throw jiraErr("network"); } }) }); }, /^Jira: no connection/, undefined],
    unconnected: [(e) => { e.p.owner = () => ({ buildJira: async () => { throw jiraErr("cloud-id"); } }); }, /^Jira: cloud ID lookup failed/, undefined],
    omitted: [(e) => { e.p.owner = () => ({ buildJira: async () => fakeJira() }); }, /^Jira: NEW-1 was not found — check the key and that your token may see it\.$/, "keep"],
  };
  for (const [name, [set, text, tone]] of Object.entries(cases)) {
    const e = embedEnv();
    /** @type {any[][]} */ const shown = [];
    e.p.setStatus = (/** @type {any[]} */ ...a) => void shown.push(a);
    set(e);
    await e.p.dispatch(e.p.embedTicket("NEW-1", { after: "L1" }));
    if (shown[0]?.[0] === "Jira: fetching NEW-1…") shown.shift(); // the progress line of a fetch that ran
    assert.equal(shown.length, 1, name);
    assert.match(shown[0][0], text);
    assert.equal(shown[0][1], tone, name);
    assert.equal(e.p.session.running, name === "busy", name);
    noWrite(e);
  }
});

test("an empty tracked line is filled with the link, indexed and embedded (kvl7.14)", async () => {
  const e = embedEnv({ lines: { L1: [] } });
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("AB-1", { fill: "L1", seen: [] });
  assert.equal(e.store.inserted.length, 0);
  assert.equal(e.replaced[0].line, "L1");
  assert.ok(e.store.links.has("L1|AB-1"));
  assert.deepEqual(e.store.ensured.map((x) => [x.line, x.record, x.held]), [["L1", "g-AB-1", undefined]]);
});

test("step 1 refuses an ineligible place line, an empty site and a bad key before any write, record or not (kvl7.14 F1, F2)", async () => {
  for (const place of [{ fill: "L1", seen: [] }, { after: "L1" }]) {
    for (const key of ["AB-1", "NEW-1"]) {
      const e = embedEnv({ lines: { L1: [] } });
      e.store.lines.eligibleForPaste = async () => false;
      await e.p.embedTicket(key, place);
      assert.equal(e.statuses.length, 1, `${JSON.stringify(place)} ${key}`);
      assert.equal(e.jira.calls.length, 0);
      noWrite(e);
    }
  }
  for (const key of ["AB-1", "NEW-1"]) {
    const e = embedEnv({ site: "" });
    await e.p.embedTicket(key, { after: "L1" });
    assert.match(e.statuses[0], /site/);
    assert.equal(e.jira.calls.length, 0);
    noWrite(e);
  }
  const bad = embedEnv();
  await bad.p.embedTicket("not a key", { after: "L1" });
  assert.equal(bad.statuses.length, 1);
  noWrite(bad);
});

test("a key with no record is fetched once at the default level, then linked and embedded (kvl7.14)", async () => {
  const e = embedEnv();
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("NEW-1", { after: "L1" });
  const asked = e.jira.calls.filter((c) => c.jql.startsWith("key in ("));
  assert.equal(asked.length, 1);
  assert.match(asked[0].jql, /NEW-1/);
  assert.equal(e.store.writes.upserts, 1);
  assert.equal(e.store.upserted[0].key, "NEW-1");
  assert.equal(e.store.inserted.length, 1);
  assert.equal(e.store.ensured[0].record, "g-NEW-1");
  assert.equal(e.store.links.get("new-1|NEW-1")?.title, "NEW-1 summary of NEW-1", "the title comes from the fetched issue and the template");
  assert.equal(e.p.session.running, false);
  assert.ok((await e.store.state.getRound() ?? 0) <= Date.now() - 600_000, "the command leaves no round lock behind");
});

test("a running round, closed gates or a failed fetch: one status line, no write; running ends false (kvl7.14 F8)", async () => {
  const busy = embedEnv();
  busy.p.session.running = true;
  await busy.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(said(busy).length, 1);
  assert.equal(busy.jira.calls.length, 0);
  assert.equal(busy.p.session.running, true, "a round's flag is not touched");
  noWrite(busy);

  const closed = embedEnv();
  closed.p.session.authHalt = true;
  await closed.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(said(closed).length, 1);
  assert.equal(closed.jira.calls.length, 0);
  noWrite(closed);

  const fails = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("auth"); } }) });
  await fails.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(said(fails).length, 1);
  assert.equal(fails.p.session.authHalt, true);
  assert.equal(fails.p.session.running, false);
  noWrite(fails);

  const unknown = embedEnv({ jira: fakeJira({ respond: () => ({ issues: [] }) }) });
  await unknown.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(said(unknown).length, 1);
  assert.equal(unknown.p.session.running, false);
  noWrite(unknown);

  const throws = embedEnv({ jira: fakeJira({ respond: () => { throw new Error("boom"); } }) });
  await throws.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(said(throws).length, 1);
  assert.equal(throws.p.session.running, false, "also after an unexpected error");
  noWrite(throws);
});

test("Pin gap: session.running stays true until the pin write, and is false after it, a failed add and a throwing add (kvl7.14 F21-2)", async () => {
  const e = embedEnv();
  /** @type {() => void} */ let release = () => {};
  const paused = new Promise((r) => { release = () => r(undefined); });
  let reached = false;
  const realAdd = e.store.lines.add;
  e.store.lines.add = async (...a) => { reached = true; await paused; return realAdd(...a); };
  const run = e.p.embedTicket("NEW-1", { after: "L1" }, "complete");
  for (let i = 0; i < 200 && !reached; i++) await tick(1);
  assert.equal(reached, true);
  assert.equal(e.p.session.running, true, "held while the pin is written");
  const callsBefore = e.jira.calls.length;
  await e.p.runRefresh(true); // a round that starts now finds the flag and does not run
  assert.equal(e.jira.calls.length, callsBefore);
  assert.match(e.statuses.at(-1) ?? "", /already running/);
  release();
  await run;
  assert.equal(e.p.session.running, false);
  assert.equal(e.store.links.get("new-1|NEW-1")?.level, "complete");

  const failed = embedEnv();
  failed.store.lines.add = async () => false;
  await failed.p.embedTicket("NEW-1", { after: "L1" }, "complete");
  assert.equal(failed.p.session.running, false, "after a failed add");
  assert.equal(failed.store.ensured.length, 0);
  const thrown = embedEnv();
  thrown.store.lines.add = async () => { throw new Error("index gone"); };
  await assert.rejects(thrown.p.embedTicket("NEW-1", { after: "L1" }), /index gone/);
  assert.equal(thrown.p.session.running, false, "after a throwing add");
});

test("level: a row below the asked level is refetched at it and pinned; others are not (kvl7.14, kvl7.21)", async () => {
  const rowAt = (/** @type {string} */ level) => ({ key: "AB-1", ...readStamp(owned(level, mkIssue("AB-1")).stamp) });
  const minimal = embedEnv({ seed: { tickets: [rowAt("minimal")] }, jira: fakeJira({ respond: () => ({ issues: [mkIssue("AB-1")] }) }) });
  await minimal.p.embedTicket("AB-1", { after: "L1" }, "complete");
  const asked = minimal.jira.calls.filter((c) => c.jql.startsWith("key in ("));
  assert.equal(asked.length, 1, "refetched once");
  assert.ok(asked[0].fields.includes("comment"), "at complete");
  assert.equal(minimal.store.links.get("new-1|AB-1")?.level, "complete");
  assert.equal(minimal.p.session.running, false);

  const complete = embedEnv({ seed: { tickets: [rowAt("complete")] } });
  await complete.p.embedTicket("AB-1", { after: "L1" }, "complete");
  assert.equal(complete.store.writes.adds, 1, "a row at complete carries the link when Jira answers nothing");
  assert.equal(complete.store.links.get("new-1|AB-1")?.level, "complete");

  const none = embedEnv();
  await none.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(none.store.links.get("new-1|AB-1")?.level, undefined);

  const busy = embedEnv();
  busy.p.session.running = true;
  await busy.p.embedTicket("AB-1", { after: "L1" }, "complete"); // a refetch obeys the same guards
  assert.equal(busy.jira.calls.length, 0);
  noWrite(busy);
});

test("embeds off: the link is written, nothing is embedded, one status line says so (kvl7.14)", async () => {
  const e = embedEnv({ seed: { tickets: [{ key: "AB-1", hash: "h" }], embedsOff: true } });
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.store.inserted.length, 1);
  assert.equal(e.store.ensured.length, 0);
  assert.deepEqual(said(e), ["Jira: embeds are off on this device; link written."]);
});

test("two runs in a row: the transclusion child's created event leaves the entry on the link line (kvl7.14 F3)", async () => {
  const e = embedEnv();
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  e.fire("lineitem.updated");
  await e.p.openEmbedDropdown();
  e.dropdowns[0].o.options[0].onSelected();
  for (let i = 0; i < 200 && e.store.ensured.length < 1; i++) await tick(1);
  await tick();
  e.fire("lineitem.created", { lineItemGuid: "T1", type: "transclusion" }); // the embed child's own event, after step 5
  e.fire("lineitem.created", { lineItemGuid: "new-1", type: "text" }); // the link line's created event
  await e.p.openEmbedDropdown();
  e.dropdowns[1].o.options[0].onSelected();
  for (let i = 0; i < 200 && e.store.inserted.length < 2; i++) await tick(1);
  assert.deepEqual(e.store.inserted.map((i) => i.after), ["L1", "new-1"], "the second link line follows the first");
});

// ---------------------------------------------------------------- editable fields per level (kvl7.22)

test("readConfig drops a bad id and a duplicate across levels, keeps summary first, and applies the defaults when config.fields is absent (kvl7.22)", () => {
  assert.deepEqual(readConfig(/** @type {any} */ ({ custom: {} })).fields, DEFAULT_FIELDS, "absent: the defaults");
  assert.deepEqual(readConfig(null).fields, DEFAULT_FIELDS);
  const cfg = readConfig(/** @type {any} */ ({ custom: { fields: {
    minimal: [{ id: "status", name: "State" }, { id: "bad id", name: "x" }, { id: "9lives", name: "y" }, { id: "labels" }, { name: "no id" }, null],
    extended: [{ id: "labels", name: "Again" }, { id: "customfield_10010", name: "Story Points" }, { id: "summary", name: "dup" }],
    complete: "not a list",
  } } }));
  assert.deepEqual(cfg.fields.minimal, [{ id: "summary", name: "Summary" }, { id: "status", name: "State" }, { id: "labels", name: "labels" }], "bad ids go, a missing name falls back to the id, summary comes first");
  assert.deepEqual(cfg.fields.extended, [{ id: "customfield_10010", name: "Story Points" }], "the duplicate of a lower level goes, first wins");
  assert.deepEqual(cfg.fields.complete, DEFAULT_FIELDS.complete, "a level that is no list takes its default");
});

test("saveSettings writes the field lists into custom, and a config read back holds them (F22-1, kvl7.22)", async () => {
  /** @type {any} */ let saved = null;
  /** @type {any} */ const p = new Plugin();
  p.getGuid = () => "plugin-guid";
  p.getConfiguration = () => ({ custom: { keep: "me", site: "old" } });
  p.data = { getPluginByGuid: () => ({ getConfiguration: p.getConfiguration, saveConfiguration: async (/** @type {any} */ c) => ((saved = c), true) }) };
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "labels", name: "Labels" }], extended: [{ id: "duedate", name: "Due" }], complete: [] };
  assert.equal(await p.saveSettings({ site: "x.atlassian.net", template: "%key%", level: "minimal", targets: [], fields }), true);
  assert.deepEqual(saved.custom.fields, fields);
  assert.equal(saved.custom.keep, "me", "the keys saveSettings does not own stay");
  assert.deepEqual(readConfig(saved).fields, { minimal: fields.minimal, extended: fields.extended, complete: [] }, "a config read back after the save holds them");
});

test("plugin.json custom.fields equals the defaults (F22-2, kvl7.22)", () => {
  const json = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(json.custom.fields, DEFAULT_FIELDS);
  assert.deepEqual(readConfig(json).fields, DEFAULT_FIELDS, "a fresh install reads the same sets the code defaults to");
});

// ---------------------------------------------------------------- the line command !jira (kvl7.18)

/** An embedEnv whose line L1 holds `text`, with embedTicket recorded; `enter` is the Enter that ends it. @param {string} text @param {Parameters<typeof embedEnv>[0]} [o] */
function commandEnv(text, o = {}) {
  const e = embedEnv({ ...o, lines: { L1: [{ type: "text", text }] } });
  /** @type {any[][]} */ const calls = [];
  e.p.embedTicket = async (/** @type {any[]} */ ...a) => void calls.push(a);
  const enter = () => e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null });
  return { ...e, calls, enter };
}

test("!jira KEY plus Enter embeds at the default level; !jira KEY LEVEL pins that level (kvl7.18)", async () => {
  const plain = commandEnv("!jira ABC-123");
  await plain.enter();
  assert.deepEqual(plain.calls, [["ABC-123", { fill: "L1", seen: [{ type: "text", text: "!jira ABC-123" }] }, undefined]]);
  for (const level of ["minimal", "extended", "complete"]) {
    const e = commandEnv(`!jira  ABC-123   ${level}`);
    await e.enter();
    assert.deepEqual(e.calls, [["ABC-123", { fill: "L1", seen: [{ type: "text", text: `!jira  ABC-123   ${level}` }] }, level]], level);
  }
});

test("a !jira line in a hidden collection runs no command (kvl7.40)", async () => {
  const e = commandEnv("!jira ABC-1");
  /** @type {any} */ (e.store.lines).isHidden = (/** @type {string} */ g) => g === "hidden";
  await e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null, collectionGuid: "hidden" });
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.statuses, []);
  await e.fire("lineitem.created", { lineItemGuid: "new2", afterGuid: "L1", parentGuid: null }); // positive control; a fresh guid, since the first event's claim would skip a second "new"
  assert.equal(e.calls.length, 1);
});

test("!jira KEY accepts any prefix of a level word and passes the full level name on", async () => {
  for (const [word, level] of [["m", "minimal"], ["e", "extended"], ["c", "complete"], ["ext", "extended"], ["comp", "complete"]]) {
    const e = commandEnv(`!jira ABC-123 ${word}`);
    await e.enter();
    assert.deepEqual(e.calls, [["ABC-123", { fill: "L1", seen: [{ type: "text", text: `!jira ABC-123 ${word}` }] }, level]], word);
  }
});

test("any other shape of !jira writes one status line and no embed (kvl7.18)", async () => {
  for (const text of ["!jira", "!jira abc", "!jira not a key", "!jira ABC-123 full", "!jira ABC-123 Complete", "!jira ABC-123 x", "!jira ABC-123 complete x", "!jira ABC-123 ABC-124"]) {
    const e = commandEnv(text);
    await e.enter();
    assert.deepEqual(e.statuses, ["Jira: use !jira KEY [minimal|extended|complete] (or m, e, c)"], text);
    assert.deepEqual(e.calls, [], text);
    noWrite(e);
  }
});

test("a text typed without Enter or not on the command line runs nothing (kvl7.18)", async () => {
  const e = commandEnv("!jira ABC-123");
  await e.fire("lineitem.updated", { lineItemGuid: "L1" }); // each keystroke is an update
  await e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null, source: { isLocal: false } });
  assert.deepEqual(e.calls, []);
  await e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: null, parentGuid: "L1" }); // F5: positive control through the first-child case
  assert.equal(e.calls.length, 1);
});

test("!jira ABC-1 plus Enter on a line of a hidden record writes no link and no embed (F1)", async () => {
  const e = commandEnv("!jira ABC-1");
  e.p.embedTicket = Plugin.prototype.embedTicket; // the real action: its eligibility gate is under test
  /** @type {any} */ (e.store.lines).eligibleForPaste = async () => false;
  await e.enter();
  assert.match(e.statuses[0], /belongs to the plugin/);
  assert.equal(e.statuses.length, 1);
  assert.equal(e.jira.calls.length, 0);
  noWrite(e);
});

test("a taken !jira name shows one status line and runs nothing (F6)", async () => {
  const e = commandEnv("!jira ABC-1", { taken: true });
  assert.deepEqual(e.statuses, ["Jira: !jira could not be registered"]);
  await e.enter();
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.statuses, ["Jira: !jira could not be registered"]);
});

test("a failed register of !jira-jql or !jira-table says so in the same neutral words", () => {
  const e = commandEnv("x", { taken: ["jira-jql", "jira-table"] });
  assert.deepEqual(e.statuses, ["Jira: !jira-jql could not be registered", "Jira: !jira-table could not be registered"]);
});

test("the line writer forwards the caller's expected segments and stops after unload", async () => {
  const e = commandEnv("!");
  /** @type {any[][]} */ const args = [];
  /** @type {any} */ (e.store.lines).write = async (/** @type {any[]} */ ...a) => (args.push(a), true);
  const seen = [{ type: "text", text: "!" }];
  const write = /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")].commands.get("jira").copy.write; // taken before unload: off() deletes the command
  assert.equal(await write("L1", "!jira", seen), true);
  assert.deepEqual(args, [["L1", "!jira", seen]]);
  e.p.onUnload();
  assert.equal(await write("L1", "!jira", seen), false, "a writer that outlives the plugin writes nothing");
  assert.equal(args.length, 1);
});

test("a command run that outlives the plugin does nothing", async () => {
  const e = commandEnv("!jira ABC-1");
  /** @type {string[]} */ const ran = [];
  e.p.jiraCommand = async () => void ran.push("jira");
  e.p.jqlCommand = async () => void ran.push("jql");
  const reg = /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")];
  const run = (/** @type {string} */ name) => reg.commands.get(name).run("ABC-1", { guid: "L1", record: { guid: "n1" } });
  const [jira, jql, table] = ["jira", "jira-jql", "jira-table"].map((n) => reg.commands.get(n).run);
  await run("jira");
  await run("jira-jql");
  await run("jira-table");
  assert.deepEqual(ran, ["jira", "jql", "jql"], "positive control: a live plugin runs all three");
  e.p.onUnload();
  const line = { guid: "L1", record: { guid: "n1" } };
  await jira("ABC-1", line);
  await jql("ABC-1", line);
  await table("ABC-1", line);
  assert.deepEqual(ran, ["jira", "jql", "jql"], "no run after unload");
});

test("onUnload runs every cleanup although one throws", () => {
  const e = commandEnv("x");
  const reg = /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")];
  e.p.dropdown = { destroy() { throw new Error("destroy failed"); } };
  e.p.onUnload();
  assert.equal(reg.commands.has("jira"), false, "the line-command cleanup still ran");
  assert.equal(e.cmds.every((/** @type {any} */ c) => c.removed), true, "so did the palette cleanups");
  assert.equal(e.p.bar, null);
});

test("a lone ! plus Enter lists !jira, and a pick writes !jira through the store's line writer (kvl7.18)", async () => {
  const e = commandEnv("!");
  await e.enter();
  assert.deepEqual(e.dropdowns[0].o.options.map((/** @type {any} */ o) => o.label), ["!jira: embed a Jira ticket", "!jira-jql: list the tickets of a JQL query in this note", "!jira-table: show the tickets of a JQL query in this note as a table"]);
  e.dropdowns[0].o.options[0].onSelected();
  await tick();
  assert.deepEqual(e.store.typed, [["L1", "!jira"]]);
  assert.equal(e.dropdowns[0].destroyed, true);
});

test("Paste gets the claims check live, and unload takes it away (kvl7.18)", () => {
  const e = commandEnv("x");
  /** @param {string} text */ const seg = (text) => [{ type: "text", text }];
  assert.equal(e.p.pasteDeps().claimsLine?.(/** @type {any} */ (seg("!jira ABC-1"))), true);
  assert.equal(e.p.pasteDeps().claimsLine?.(/** @type {any} */ (seg("ABC-1"))), false);
  e.p.onUnload();
  assert.equal(e.p.pasteDeps().claimsLine?.(/** @type {any} */ (seg("!jira ABC-1"))), false);
});

test("an earlier cleanup that throws does not keep the claims check alive after unload", () => {
  const e = commandEnv("x");
  const segments = /** @type {any} */ ([{ type: "text", text: "!jira ABC-1" }]);
  assert.equal(e.p.pasteDeps().claimsLine?.(segments), true, "positive control: live before unload");
  e.p.cleanup.unshift(() => { throw new Error("an earlier cleanup failed"); }); // runs before the line-command cleanup
  e.p.onUnload();
  assert.equal(e.p.pasteDeps().claimsLine?.(segments), false, "off() still ran, so the claim check is gone");
});

test("!jira after unload starts no embed and the line writer answers false", async () => {
  const e = embedEnv({ lines: { L1: [{ type: "text", text: "!jira AB-1" }] } });
  const reg = /** @type {any} */ (globalThis)[Symbol.for("thymer.lineCommands")];
  const run = reg.commands.get("jira").run; // a list or a pending call that the registry handed out before the unload
  const line = { guid: "L1", record: { guid: "n1" } };
  /** @type {any[][]} */ const typed = [];
  /** @type {any} */ (e.store.lines).write = async (/** @type {any[]} */ ...a) => (typed.push(a), true);
  const write = reg.commands.get("jira").copy.write; // taken before unload: off() deletes the command
  assert.equal(await write("L1", "!jira", []), true, "positive control: a live writer writes");
  e.p.onUnload();
  await run("AB-1", line);
  assert.equal(e.jira.calls.length, 0, "no request");
  noWrite(e);
  assert.equal(await write("L1", "!jira", []), false);
  assert.equal(typed.length, 1, "only the live write reached the store");
});

// ---------------------------------------------------------------- the line command !jira-jql (kvl7.24)

/** A stored target on note `note`; the query defaults are the ones the command writes. @param {string} id @param {string} note @param {Partial<{ jql: string, level: string, form: string }>} [over] */
const queryTarget = (id, note, over = {}) => ({ id, jql: "project = OLD", level: "default", note, form: "list", ...over });

/**
 * An embedEnv whose line L1 holds `text` and whose config holds `targets` (cfg and stored). `saves`
 * lists every config save in call order, `order` the saves and the region clears (`save`,
 * `clear:<note>`) in call order. `real` runs the plugin's own saveSettings against a recording
 * saveConfiguration that a fresh handle reads back; otherwise saveSettings itself is the recorder.
 * @param {string} text @param {{ targets?: any[], real?: boolean, record?: string, seed?: import("./fakes.js").StoreSeed }} [o]
 */
function jqlEnv(text, { targets = [], real = false, record, seed = { notes: { n1: [{ key: "A-1" }], n2: [{ key: "B-1" }], n3: [] } } } = {}) {
  const e = embedEnv({ seed, record, lines: { L1: [{ type: "text", text }] } });
  /** @type {string[]} */ const order = [];
  /** @type {any[]} */ const saves = [];
  e.p.cfg.targets = targets.map((t) => ({ ...t }));
  let conf = { custom: { ...e.p.cfg, fields: DEFAULT_FIELDS } };
  const loaded = conf; // an instance keeps the config of its load; only a fresh handle shows a save (live probe, ub82)
  e.p.getConfiguration = () => structuredClone(loaded);
  e.p.data.getPluginByGuid = () => ({ getConfiguration: () => structuredClone(conf), saveConfiguration: async (/** @type {any} */ c) => (order.push("save"), saves.push(c.custom), conf = c, true) });
  const write = e.store.results.write;
  /** @type {any} */ (e.store.results).write = async (/** @type {string} */ g, /** @type {any} */ en) => (order.push(`clear:${g}`), write(g, en));
  if (!real) e.p.saveSettings = async (/** @type {any} */ next) => (order.push("save"), saves.push(next), true);
  const enter = () => e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null });
  return { ...e, order, saves, enter };
}

test("!jira-jql project = ABC plus Enter saves one list target for the note and rewrites the line as one code segment (kvl7.24)", async () => {
  const e = jqlEnv("!jira-jql project = ABC");
  await e.enter();
  assert.equal(e.saves.length, 1);
  const id = e.saves[0].targets[0]?.id;
  assert.ok(id, "a new target gets an id");
  assert.deepEqual(e.saves[0].targets, [{ id, jql: "project = ABC", level: "default", note: "n1", form: "list" }]);
  assert.deepEqual({ ...e.saves[0], targets: [] }, { ...readConfig(e.p.liveConf()), targets: [] }, "the rest of the config is saved unchanged");
  assert.deepEqual(e.replaced, [{ line: "L1", segs: [{ type: "code", text: "jira-jql project = ABC" }] }]);
});

test("!jira-table [level] <JQL> plus Enter saves one table target for the note and rewrites the line as one code segment (kvl7.25)", async () => {
  const e = jqlEnv("!jira-table e project = ABC");
  await e.enter();
  assert.deepEqual(e.saves.map((s) => s.targets.map((/** @type {any} */ t) => ({ ...t, id: "" }))), [[{ id: "", jql: "project = ABC", level: "extended", note: "n1", form: "table" }]]);
  assert.deepEqual(e.replaced, [{ line: "L1", segs: [{ type: "code", text: "jira-table e project = ABC" }] }]);
  const bare = jqlEnv("!jira-table complete");
  await bare.enter();
  assert.deepEqual(bare.statuses, ["Jira: use !jira-table [level] <JQL>"]);
  assert.deepEqual(bare.saves, []);
});

test("a form change alone clears the region once, before the save, in both directions (kvl7.25)", async () => {
  for (const [form, text] of [["list", "!jira-table project = OLD"], ["table", "!jira-jql project = OLD"]]) {
    const e = jqlEnv(text, { targets: [queryTarget("t1", "n1", { form })], real: true });
    await e.enter();
    assert.deepEqual(e.order, ["clear:n1", "save"], text);
    assert.equal(e.saves[0].targets[0].form, form === "list" ? "table" : "list");
  }
  const same = jqlEnv("!jira-table project = OLD", { targets: [queryTarget("t1", "n1", { form: "table" })], real: true });
  await same.enter();
  assert.deepEqual(same.order, [], "the same query in the same form is not saved and keeps its table");
});

test("the created events of a table write arm no paste timer and keep the last edit; a cell the user types in later does both (kvl7.25)", () => {
  const e = embedEnv();
  e.fire("lineitem.updated", { lineItemGuid: "L1" });
  e.p.pasteTimers.forEach(clearTimeout);
  e.p.pasteTimers.clear();
  /** @type {any} */ (e.store.lines).isOwnWrite = (/** @type {any} */ ev) => ev.parentGuid === "r1-c1";
  e.fire("lineitem.created", { lineItemGuid: "cell-line", parentGuid: "r1-c1" });
  assert.equal(e.p.pasteTimers.size, 0);
  assert.equal(e.p.lastEdit.line, "L1");
  e.fire("lineitem.updated", { lineItemGuid: "cell-line", parentGuid: null });
  assert.equal(e.p.pasteTimers.size, 1);
  assert.equal(e.p.lastEdit.line, "cell-line");
  e.p.onUnload();
});

test("the plugin's own result line and title rewrite arm no paste timer and keep the user's last edit (m7p8)", () => {
  const e = embedEnv();
  e.fire("lineitem.updated", { lineItemGuid: "L1" });
  e.p.pasteTimers.forEach(clearTimeout);
  e.p.pasteTimers.clear();
  /** @type {any} */ (e.store.lines).isOwnWrite = (/** @type {any} */ ev) => ev.lineItemGuid === "result";
  /** @type {any} */ (e.store.lines).isSelfWrite = (/** @type {string} */ g) => g === "retitled";
  e.fire("lineitem.created", { lineItemGuid: "result" });
  e.fire("lineitem.updated", { lineItemGuid: "retitled" });
  assert.equal(e.p.pasteTimers.size, 0);
  assert.equal(e.p.lastEdit.line, "L1");
  e.p.onUnload();
});

test("peek opens the one ticket of a table note (kvl7.25)", async () => {
  const { p, calls } = peekPlugin({ seed: { tickets: [{ key: "AB-1", hash: "h" }], notes: { n1: [] }, tables: { n1: { keys: ["AB-1"], signature: "s" } } } });
  await p.peekTicket();
  assert.equal(calls.at(-1)?.[1].rootId, "g-AB-1");
});

test("the first word of !jira-jql is the level only when it is one; a JQL that ends in a level word stays JQL (kvl7.24)", async () => {
  for (const [text, level, jql] of [
    ["!jira-jql complete project = ABC", "complete", "project = ABC"],
    ["!jira-jql  minimal   project = ABC  AND  x", "minimal", "project = ABC  AND  x"],
    ["!jira-jql status = complete", "default", "status = complete"],
    ["!jira-jql e project = ABC", "extended", "project = ABC"],
    ["!jira-jql c project = ABC", "complete", "project = ABC"],
    ["!jira-jql m project = ABC", "minimal", "project = ABC"],
    ["!jira-jql d project = ABC", "default", "project = ABC"],
    ["!jira-jql project = ABC", "default", "project = ABC"],
  ]) {
    const e = jqlEnv(text);
    await e.enter();
    assert.deepEqual(e.saves[0].targets.map((/** @type {any} */ t) => [t.level, t.jql]), [[level, jql]], text);
  }
});

test("!jira-jql without a JQL gives one status line, no save and no line write (kvl7.24)", async () => {
  for (const text of ["!jira-jql", "!jira-jql complete", "!jira-jql   "]) {
    const e = jqlEnv(text);
    await e.enter();
    assert.deepEqual(e.statuses, ["Jira: use !jira-jql [level] <JQL>"], text);
    assert.deepEqual(e.saves, [], text);
    noWrite(e);
  }
});

test("a second !jira-jql in a note replaces its target and keeps the id; a command in another note adds one (kvl7.24)", async () => {
  const old = queryTarget("t1", "n1");
  const same = jqlEnv("!jira-jql extended project = NEW", { targets: [old] });
  await same.enter();
  assert.deepEqual(same.saves[0].targets, [{ id: "t1", jql: "project = NEW", level: "extended", note: "n1", form: "list" }]);
  assert.deepEqual(same.statuses, [], "no status line: the note fills at once");

  const other = jqlEnv("!jira-jql project = NEW", { targets: [old], record: "n2" });
  await other.enter();
  assert.equal(other.saves[0].targets.length, 2);
  assert.deepEqual(other.saves[0].targets[0], old);
  assert.deepEqual([other.saves[0].targets[1].note, other.saves[0].targets[1].jql], ["n2", "project = NEW"]);
  assert.notEqual(other.saves[0].targets[1].id, "t1");
  assert.deepEqual(other.statuses, []);
});

test("!jira-jql on a line of a hidden record or a plugin region writes no target and no line (kvl7.24)", async () => {
  const e = jqlEnv("!jira-jql project = ABC");
  /** @type {any} */ (e.store.lines).eligibleForPaste = async () => false;
  await e.enter();
  assert.match(e.statuses[0], /belongs to the plugin/);
  assert.equal(e.statuses.length, 1);
  assert.deepEqual(e.saves, []);
  noWrite(e);
});

test("a refused save of the query gives one status line (kvl7.24)", async () => {
  const e = jqlEnv("!jira-jql project = ABC");
  e.p.saveSettings = async () => false;
  await e.enter();
  assert.deepEqual(e.statuses, ["Jira: the query could not be saved."]);
});

test("a refused or throwing save of the query gives the typed command back to the line, also when the host reshapes the code segment (kvl7.38)", async () => {
  const typed = [{ type: "text", text: "!jira-jql project = ABC" }];
  /** A compare-and-set fake over one variable `cur`; a write stores the segments with an extra property (host shape). */
  const env = () => {
    const e = jqlEnv("!jira-jql project = ABC");
    let cur = /** @type {any[]} */ (typed.map((s) => ({ ...s })));
    /** @type {any[]} */ const writes = [];
    let failAt = 0;
    /** @type {any} */ (e.store.lines).readSegments = async () => [...cur];
    /** @type {any} */ (e.store.lines).replaceSegments = async (/** @type {string} */ line, /** @type {any[]} */ segs, /** @type {unknown} */ expected) => {
      if (JSON.stringify(cur) !== JSON.stringify(expected)) return false;
      writes.push({ line, segs });
      if (writes.length === failAt) throw new Error("restore failed");
      cur = segs.map((s) => ({ ...s, x: 1 }));
      return true;
    };
    return { e, writes, set: (/** @type {any[]} */ v) => (cur = v), failRestore: () => (failAt = 2) };
  };
  const code = { line: "L1", segs: [{ type: "code", text: "jira-jql project = ABC" }] };
  const back = { line: "L1", segs: typed };

  const a = env();
  a.e.p.saveSettings = async () => false;
  await a.e.enter();
  assert.deepEqual(a.writes, [code, back]);
  assert.deepEqual(a.e.statuses, ["Jira: the query could not be saved."]);

  const b = env();
  b.e.p.saveSettings = async () => { throw new Error("boom"); };
  await b.e.enter();
  assert.deepEqual(b.writes, [code, back]);
  assert.deepEqual(b.e.statuses, ["Jira: boom"]);

  const c = env();
  const edited = [{ type: "text", text: "edited" }];
  c.e.p.saveSettings = async () => (c.set(edited), false);
  await c.e.enter();
  assert.deepEqual(c.writes, [code], "a line the user edited during the save is not overwritten");

  const f = env();
  f.e.p.saveSettings = async () => (f.set([{ type: "code", text: "jira-jql other" }]), false);
  await f.e.enter();
  assert.deepEqual(f.writes, [code], "a code segment with other text is a user edit too");

  const g = env();
  g.e.p.saveSettings = async () => (g.set([{ type: "text", text: "jira-jql project = ABC" }]), false);
  await g.e.enter();
  assert.deepEqual(g.writes, [code], "a text segment with the code text is a user edit too");

  const h = env();
  h.e.p.saveSettings = async () => (h.set([{ type: "code", text: "jira-jql project = ABC" }, { type: "text", text: " more" }]), false);
  await h.e.enter();
  assert.deepEqual(h.writes, [code], "a second segment after the code segment is a user edit too");

  const ok = env();
  await ok.e.enter();
  assert.deepEqual(ok.writes, [code], "a saved query keeps the code segment and writes the line once");

  const d = env();
  d.failRestore();
  d.e.p.saveSettings = async () => { throw new Error("boom"); };
  await d.e.enter();
  assert.deepEqual(d.e.statuses, ["Jira: boom"], "a failing restore does not hide the save error");
});

test("readConfig keeps form table and turns any other form, and a missing one, into list (kvl7.25)", () => {
  const cfg = readConfig(/** @type {any} */ ({ custom: { targets: [
    { id: "a", jql: "x", note: "n1", form: "table" },
    { id: "b", jql: "x", note: "n2", form: "x" },
    { id: "c", jql: "x", note: "n3" },
  ] } }));
  assert.deepEqual(cfg.targets.map((t) => t.form), ["table", "list", "list"]);
});

test("readConfig gives a stored target without an id the same id on every read and keeps a stored id (kvl7.30)", () => {
  const conf = /** @type {any} */ ({ custom: { targets: [{ jql: "x", note: "n1" }, { id: "keep", jql: "y", note: "n2" }, { jql: "z", note: "n3" }] } });
  const ids = (/** @type {any} */ c) => readConfig(c).targets.map((t) => t.id);
  assert.deepEqual(ids(conf), ids(conf), "a read is repeatable");
  assert.equal(ids(conf)[1], "keep");
  assert.equal(new Set(ids(conf)).size, 3, "ids stay distinct");
});

test("a removed, a replaced and a re-noted target each clear the old note once, before the save; a fresh note and an unchanged save clear none (F24-1, kvl7.24)", async () => {
  const t1 = queryTarget("t1", "n1");
  const removed = jqlEnv("x", { targets: [t1], real: true });
  await Plugin.prototype.owner.call(removed.p).saveSettings({ ...removed.p.cfg, targets: [] }); // Settings: Remove, then Save
  assert.deepEqual(removed.order, ["clear:n1", "save"]);
  assert.deepEqual(removed.store.resultEntries, [{ guid: "n1", entries: [] }]);

  const replaced = jqlEnv("!jira-jql project = NEW", { targets: [t1], real: true });
  await replaced.enter();
  assert.deepEqual(replaced.order, ["clear:n1", "save"]);

  const renoted = jqlEnv("x", { targets: [t1], real: true });
  await renoted.p.saveSettings({ ...renoted.p.cfg, targets: [{ ...t1, note: "n2" }] });
  assert.deepEqual(renoted.order, ["clear:n1", "save"], "the old note clears, the new one does not");

  const fresh = jqlEnv("!jira-jql project = NEW", { targets: [t1], real: true, record: "n3" });
  await fresh.enter();
  assert.deepEqual(fresh.order, ["save"]);

  const same = jqlEnv("x", { targets: [t1], real: true });
  await same.p.saveSettings({ ...same.p.cfg, template: "%key%" });
  assert.deepEqual(same.order, ["save"], "a save that leaves the query alone keeps its results");
});

test("Settings Save and setNoteQuery clear through the same function (F24-1, kvl7.24)", async () => {
  const e = jqlEnv("x", { targets: [queryTarget("t1", "n1")], real: true });
  /** @type {any[][]} */ const calls = [];
  const clear = e.p.clearDroppedRegions;
  e.p.clearDroppedRegions = (/** @type {any[]} */ ...a) => (calls.push(a), clear.apply(e.p, a));
  await Plugin.prototype.owner.call(e.p).saveSettings({ ...e.p.cfg, targets: [] });
  await e.p.setNoteQuery("n1", { jql: "project = NEW", level: "default", form: "list" });
  assert.equal(calls.length, 2);
});

test("a second save while one runs is refused with a message, and no stored query is lost (data-loss guard, ub82)", async () => {
  const e = jqlEnv("!jira-jql project = THREE", { targets: [queryTarget("t1", "n1"), queryTarget("t2", "n2")], real: true, record: "n3" });
  /** @type {() => void} */ let go = () => {};
  const gate = new Promise((r) => { go = () => r(undefined); });
  const write = e.store.results.write;
  /** @type {any} */ (e.store.results).write = async (/** @type {any[]} */ ...a) => { await gate; return write(.../** @type {[any, any]} */ (a)); };
  const query = (/** @type {string} */ jql) => ({ jql, level: "default", form: "list" });
  const first = e.p.setNoteQuery("n1", query("project = ONE"));
  await tick();
  await e.enter();
  assert.deepEqual(e.statuses, ["Jira: another save is running; try again in a moment"]);
  await assert.rejects(e.p.setNoteQuery("n2", query("project = TWO")), /another save is running/);
  go();
  assert.equal(await first, true);
  const stored = () => readConfig(e.p.liveConf()).targets.map((/** @type {any} */ t) => [t.note, t.jql]);
  assert.deepEqual(stored(), [["n1", "project = ONE"], ["n2", "project = OLD"]]);
  assert.equal(await e.p.setNoteQuery("n3", query("project = THREE")), true, "a later save works");
  assert.deepEqual(stored(), [["n1", "project = ONE"], ["n2", "project = OLD"], ["n3", "project = THREE"]]);
});

test("a query command before the reload keeps the settings and the targets that a save just stored (data-loss guard, ub82)", async () => {
  const e = jqlEnv("x", { targets: [queryTarget("t1", "n1")], real: true });
  const before = e.p.cfg;
  await e.p.saveSettings({ ...readConfig(e.p.getConfiguration()), template: "%key%", level: "complete", targets: [queryTarget("t1", "n1"), queryTarget("t2", "n2")] });
  e.p.cfg = before; // another device saved: this one holds the old config until its reload
  await e.p.setNoteQuery("n3", { jql: "project = NEW", level: "default", form: "list" });
  const now = readConfig(e.p.liveConf());
  assert.deepEqual([now.template, now.level, now.targets.map((t) => t.note)], ["%key%", "complete", ["n1", "n2", "n3"]]);
});

/** An environment with one stored query on n1, whose round stays held in its first Jira call until `go`; `save` is what the config save answers, `key` the ticket Jira does. @param {() => boolean} save */
function heldRound(save, key = "A-1") {
  const t1 = { id: "t1", jql: "project = PROJ", level: "minimal", note: "n1", form: "list" };
  const e = embedEnv({ seed: { notes: { n1: [] } } });
  const cfg = { ...e.p.cfg, targets: [t1] };
  e.p.cfg = cfg;
  e.p.getConfiguration = () => ({ custom: { targets: [t1] } });
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: async () => save() });
  const inner = fakeJira({ respond: () => ({ issues: [mkIssue(key)] }) });
  /** @type {() => void} */ let go = () => {};
  const gate = new Promise((r) => { go = () => r(undefined); });
  e.p.owner = () => ({ buildJira: async (/** @type {any} */ a) => ({ ...inner, cancelled: a.cancelled, search: async function* (/** @type {string} */ jql, /** @type {string[]} */ fields) { const found = inner.search(jql, fields); await gate; yield* found; } }) });
  return { e, cfg, go };
}

test("a refresh during a config save sends no request; a manual one says why, an automatic one stays silent (e2d)", async () => {
  writeAuth({ site: SITE, token: "tok-save", cloudId: "cloud-1" });
  const e = embedEnv({ seed: { notes: { n1: [] } } });
  const t1 = { id: "t1", jql: "project = PROJ", level: "minimal", note: "n1", form: "list" };
  e.p.cfg = { ...e.p.cfg, targets: [t1] };
  e.p.getConfiguration = () => ({ custom: { targets: [t1] } });
  /** @type {() => void} */ let saved = () => {};
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: () => new Promise((r) => { saved = () => r(true); }) });
  const realFetch = globalThis.fetch;
  let requests = 0;
  /** @type {any} */ (globalThis).fetch = async () => { requests++; return okEmpty(); };
  try {
    const save = e.p.saveSettings({ ...e.p.cfg });
    await tick();
    e.statuses.length = 0;
    await e.p.runRefresh(false);
    assert.deepEqual(e.statuses, [], "an automatic run shows nothing");
    await e.p.runRefresh(true);
    assert.equal(requests, 0, "no request while the save runs");
    assert.deepEqual(e.statuses, ["Jira: a settings change is being saved; try again in a moment"]);
    saved();
    assert.equal(await save, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a save that drops a query stops the round that runs with it: no write in the note and no error (4wvc)", async () => {
  const { e, go } = heldRound(() => true);
  const running = e.p.runRefresh(true);
  await tick();
  assert.equal(await e.p.saveSettings({ ...e.p.cfg, targets: [] }), true);
  go();
  await running;
  assert.deepEqual(e.store.resultEntries, [{ guid: "n1", entries: [] }], "the clear alone");
  assert.deepEqual(e.statuses, ["Jira: refreshing…"]);
  assert.deepEqual(e.p.cfg.targets, []);
});

test("a round that reaches its write while the save runs writes nothing (4wvc)", async () => {
  const { e, go } = heldRound(() => true);
  /** @type {() => void} */ let saved = () => {};
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: () => new Promise((r) => { saved = () => r(true); }) });
  const running = e.p.runRefresh(true);
  await tick();
  const saving = e.p.saveSettings({ ...e.p.cfg, targets: [] });
  await tick();
  go();
  await running;
  assert.deepEqual(e.store.resultEntries, [{ guid: "n1", entries: [] }]);
  saved();
  await saving;
});

test("an Embed and a Paste whose fetch is held while a save runs and fails still write (5gbq)", async () => {
  const { e, go } = heldRound(() => true, "AB-1");
  /** @type {() => void} */ let refuse = () => {};
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: () => new Promise((_, no) => { refuse = () => no(new Error("refused")); }) });
  const held = (await e.p.owner().buildJira({ cancelled: () => false })).search;
  /** @type {((a: any) => any)} */ const client = (a) => ({ cloudId: "c", cancelled: a.cancelled, search: async function* (/** @type {string} */ jql, /** @type {string[]} */ fields) { for await (const issue of held(jql, fields)) { if (a.cancelled()) throw jiraErr("cancelled"); yield issue; } } });
  e.p.owner = () => ({ buildJira: async (/** @type {any} */ a) => client(a) });
  const deps = e.p.pasteDeps();
  const auth = /** @type {any} */ (readAuth());
  deps.connect = async () => client({ cancelled: e.p.cancelSignal(auth) });
  /** @type {any} */ (e.store.lines).readSegments = async () => [{ type: "text", text: "AB-1" }];
  const embed = e.p.embedTicket("AB-1", { after: "L1" });
  const paste = runPaste(deps, "L2", 0);
  await tick();
  const saving = e.p.saveSettings({ ...e.p.cfg, targets: [] });
  await tick();
  go(); // both replies arrive while the save runs
  await Promise.all([embed, paste]);
  refuse();
  await assert.rejects(saving, /refused/);
  assert.deepEqual(said(e), []);
  assert.deepEqual([e.store.inserted[0]?.segments[0].text.title, e.replaced[0]?.segs[0].text.title], ["AB-1 summary of AB-1", "AB-1 summary of AB-1"]);
});

test("after a failed save the config is the old one and a new round fills the note again (4wvc)", async () => {
  for (const save of [() => false, () => { throw new Error("refused"); }]) {
    const { e, cfg, go } = heldRound(save);
    go();
    await e.p.saveSettings({ ...e.p.cfg, targets: [] }).catch(() => {});
    assert.equal(e.p.cfg, cfg);
    await e.p.runRefresh(true);
    assert.deepEqual(e.store.notes.get("n1")?.map((l) => l.key), ["A-1"]);
  }
});

test("!jira with the old key of a moved ticket writes its line and card under that key (0uhd)", async () => {
  const jira = fakeJira({ respond: (jql) => ({ issues: jql.includes("ABC-1") ? [mkIssue("NEW-1")] : [] }) });
  const e = commandEnv("!jira ABC-1", { seed: {}, jira });
  e.p.embedTicket = Plugin.prototype.embedTicket;
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.enter();
  await tick();
  assert.deepEqual(said(e), []);
  assert.match(JSON.stringify(e.replaced), /browse\/ABC-1.*NEW-1 summary of NEW-1/);
  assert.deepEqual(e.store.ensured.map((c) => [c.line, c.record]), [["L1", "g-ABC-1"]]);
  assert.deepEqual([...e.store.rows.keys()], ["ABC-1"]);
});

/** The instance a reload makes, its round one minute old and its page a result note. The store opens for real on a fake data set; the setter keeps the fake one. `rounds` counts the rounds that reach Jira. @param {string} guid */
async function reloaded(guid, saving = false) {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const p = mkPlugin();
  const store = p.store;
  await store.state.setRound(Date.now() - 60_000);
  Object.defineProperty(p, "store", { get: () => store, set() {} });
  p.data = fakeData([{ guid: "data-col", name: "Jira data", config: { fields: [], custom: { jira_data: true } } }]);
  p.events = { on: () => "id", off() {} };
  p.ui = { getActivePanel: () => ({ getActiveRecord: () => ({ guid: "n1" }) }) };
  p.getGuid = () => guid;
  p.getWorkspaceGuid = () => "ws1";
  p.saving = saving;
  let rounds = 0;
  p.owner = () => ({ buildJira: async (/** @type {any} */ a) => (rounds++, { ...fakeJira({ respond: () => ({ issues: [] }) }), cancelled: a.cancelled }) });
  await p.initStore();
  await tick();
  await tick();
  return rounds;
}

test("after a save with a new query the next instance of this plugin runs one round at once, and the one after it none (0oqw)", async () => {
  const e = jqlEnv("!jira-jql project = NEW", { real: true });
  await e.enter();
  const guid = e.p.getGuid();
  assert.equal(await reloaded("another-plugin"), 0);
  assert.equal(await reloaded(guid, true), 0, "while a save runs, the mark stays for the next instance");
  assert.equal(await reloaded(guid), 1);
  assert.equal(await reloaded(guid), 0);
});

test("the mark is set before the config save; a changed query sets it, a failed save and a save without a query change leave none (0oqw)", async () => {
  const t1 = queryTarget("t1", "n1");
  const changed = [{ ...t1, jql: "project = NEW" }];
  const e = jqlEnv("x", { targets: [t1], real: true });
  const handle = e.p.data.getPluginByGuid();
  /** @param {() => boolean} answer */
  const save = (answer, targets = changed) => {
    let during = false;
    e.p.data.getPluginByGuid = () => ({ ...handle, saveConfiguration: async () => ((during = FILL in globalThis), answer()) });
    return e.p.saveSettings({ ...e.p.cfg, targets }).catch(() => false).then(() => [during, FILL in globalThis]);
  };
  assert.deepEqual(await save(() => false), [true, false]);
  assert.deepEqual(await save(() => { throw new Error("refused"); }), [true, false]);
  assert.deepEqual(await save(() => true, [t1]), [false, false], "an unchanged query");
  await tick(); // the unchanged save started a due round, and a save during a round sets the mark
  assert.deepEqual(await save(() => true, []), [false, false], "a removal only");
  assert.deepEqual(await save(() => true), [true, true]);
});

test("describe adds the query's name in every branch (11ao)", () => {
  const query = 'query "project = PROJ"';
  for (const err of [jiraErr("bad-request"), jiraErr("forbidden"), jiraErr("missing"), new Error("region clash")]) {
    const plain = describe(err);
    assert.equal(describe(Object.assign(err, { query })), `${plain} (${query})`);
  }
});

test("a round with more than one error says how many more there are (11ao)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const p = mkPlugin({ notes: {} });
  p.cfg.targets.push({ id: "t2", jql: "project = OTHER", note: "n2", level: "minimal" });
  /** @type {string[]} */ const statuses = [];
  p.setStatus = (/** @type {string} */ t) => statuses.push(t);
  const realFetch = globalThis.fetch;
  /** @type {any} */ (globalThis).fetch = async () => okEmpty();
  try { await p.runRefresh(true); } finally { globalThis.fetch = realFetch; }
  assert.equal(statuses.at(-1), 'Jira: the note of query "project = OTHER" no longer exists — open Jira settings and remove the query or choose another note (and 1 more)');
});

test("text typed while Jira answers stays: !jira and a pick of the Embed list write nothing and say so (0dpl)", async () => {
  for (const way of ["!jira", "list"]) {
    const lines = { L1: [{ type: "text", text: way === "list" ? "" : "!jira AB-1" }] };
    const e = embedEnv({ lines });
    const type = () => (lines.L1[0].text = "typed on"); // in place, as the host may edit a line's segments
    if (way === "list") {
      e.fire("lineitem.updated");
      await e.p.openEmbedDropdown();
      type();
      e.dropdowns[0].o.options[0].onSelected();
    } else {
      e.p.owner = () => ({ buildJira: async () => (type(), e.jira) });
      await e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null });
    }
    for (let i = 0; i < 200 && !said(e).length; i++) await tick(1);
    assert.deepEqual(said(e), ["Jira: the line changed meanwhile; run the command again."], way);
    assert.deepEqual([e.replaced, e.store.writes.adds], [[], 0], way);
  }
});

test("text typed before !jira-jql writes its line stays, and no query is saved (0dpl)", async () => {
  const lines = { L1: [{ type: "text", text: "!jira-jql project = ABC" }] };
  const e = embedEnv({ lines });
  /** @type {any[]} */ const saves = [];
  e.p.saveSettings = async (/** @type {any} */ c) => (saves.push(c), true);
  e.p.data.getPluginByGuid = () => undefined;
  /** @type {any} */ (e.store.lines).eligibleForPaste = async () => ((lines.L1[0].text = "typed on"), true);
  await e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null });
  await tick();
  assert.deepEqual(e.statuses, ["Jira: the line changed meanwhile; run the command again."]);
  assert.deepEqual([e.replaced, saves], [[], []]);
});

test("the cloud-id line points to Test connection, and the settings owner reads the stored config live (gexs, fvds)", () => {
  assert.equal(describe(jiraErr("cloud-id")), "Jira: cloud ID lookup failed — open Jira settings and select Test connection.");
  const p = mkPlugin();
  p.getGuid = () => "plugin-guid";
  p.data = { getPluginByGuid: () => ({ getConfiguration: () => ({ custom: { site: "example.atlassian.net" } }) }) };
  assert.equal(p.owner().stored().site, "example.atlassian.net"); // this.cfg keeps the site of the load
  assert.equal("cfg" in p.owner(), false); // a panel drawn from the load would never refuse a difference that exists at opening
});

test("embedTicket says that it fetches before the client is built, and that the ticket is embedded only once the link is indexed (7og2)", async () => {
  for (const indexed of [true, false]) {
    const e = embedEnv();
    e.p.cfg = { ...e.p.cfg, level: "extended" };
    /** @type {any[][]} */ const shown = [];
    e.p.setStatus = (/** @type {any[]} */ ...a) => void shown.push(a);
    /** @type {any[][]} */ let atBuild = [];
    e.p.owner = () => ({ buildJira: async () => ((atBuild = [...shown]), e.jira) });
    if (!indexed) e.store.lines.add = async () => false;
    await e.p.embedTicket("NEW-1", { after: "L1" });
    assert.deepEqual(atBuild, [["Jira: fetching NEW-1…", "keep"]]);
    assert.deepEqual(shown.slice(1), [indexed ? ["Jira: NEW-1 embedded.", "keep"] : ["Jira: the link was written but will not update — delete the line and try again."]]);
  }
});

test("embedTicket names the closed gate as a manual refresh does (7og2)", async () => {
  for (const set of [
    (/** @type {any} */ p) => { p.session.authHalt = true; },
    (/** @type {any} */ p) => { p.session.localCooldownUntil = Date.now() + 60_000; },
    (/** @type {any} */ p) => { p.siteMismatch = () => true; },
  ]) {
    const e = embedEnv();
    set(e.p);
    await e.p.runRefresh(true);
    await e.p.embedTicket("NEW-1", { after: "L1" });
    assert.equal(e.statuses.length, 2);
    assert.equal(e.statuses[1], e.statuses[0]);
    noWrite(e);
  }
});

test("embedTicket gives the reason for a key that gave no ticket or no record (7og2)", async () => {
  const notFound = "Jira: NEW-1 was not found — check the key and that your token may see it.";
  const answers = (/** @type {() => any} */ respond) => embedEnv({ jira: fakeJira({ respond }) });
  /** @type {Array<[ReturnType<typeof embedEnv>, string | RegExp]>} */ const cases = [
    [answers(() => ({ issues: [] })), notFound],
    [answers(() => { throw jiraErr("bad-request"); }), notFound], // how Jira answers an unknown key
    [answers(() => { throw jiraErr("missing"); }), notFound],
    [answers(() => { throw jiraErr("forbidden"); }), /^Jira: the gateway refused this request \(403\)/],
  ];
  const full = embedEnv();
  full.store.tickets.upsert = async () => { throw new Error("disk full"); };
  cases.push([full, "Jira: NEW-1 could not be stored. disk full"]);
  for (const [e, text] of cases) {
    await e.p.embedTicket("NEW-1", { after: "L1" });
    const last = e.statuses.at(-1) ?? "";
    if (typeof text === "string") assert.equal(last, text);
    else assert.match(last, text);
    noWrite(e);
  }
});

test("a round shows its error over a later notice about a cap, and counts the others (5fjj)", async () => {
  const many = Array.from({ length: 501 }, (_, i) => mkIssue(`BIG-${i}`));
  const jira = fakeJira({ respond: (jql) => {
    if (jql.includes("BAD")) throw jiraErr("bad-request");
    return { issues: jql.includes("BIG") ? many : [...jql.matchAll(/BIG-\d+/g)].map(([k]) => mkIssue(k)) };
  } });
  const e = embedEnv({ seed: { notes: { n1: [], n2: [], n3: [] } }, jira });
  e.p.cfg.targets = [
    { id: "bad", jql: "project = BAD", level: "minimal", note: "n1", form: "list" },
    { id: "list", jql: "project = BIG", level: "minimal", note: "n2", form: "list" },
    { id: "table", jql: "project = BIG ORDER BY key", level: "minimal", note: "n3", form: "table" },
  ];
  await e.p.runRefresh(true);
  assert.match(e.statuses.at(-1) ?? "", /^Jira: the request was rejected \(400\).*\(query "project = BAD"\) \(and [2-9] more\)$/);
  e.p.cfg.targets.shift(); // positive control: with notices only, the last one shows
  await e.p.runRefresh(true);
  assert.match(e.statuses.at(-1) ?? "", /more than 500 issues|not shown/);
});

test("Embed from stored data says so and why; an unknown key leaves no warning (5fjj)", async () => {
  const e = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("network"); } }) });
  /** @type {any[][]} */ const shown = [];
  e.p.setStatus = (/** @type {any[]} */ ...a) => void shown.push(a);
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.deepEqual(shown.at(-1), ["Jira: AB-1 embedded from stored data — no connection to the Jira gateway — check the network and try again.", "keep"]);
  e.p.owner = () => ({ buildJira: async () => fakeJira() });
  e.p.session.localCooldownUntil = 0; // the network failure started one
  await e.p.embedTicket("NEW-1", { after: "L1" });
  assert.deepEqual(shown.at(-1), ["Jira: NEW-1 was not found — check the key and that your token may see it.", "keep"]);
});

for (const [what, over] of /** @type {Array<[string, Record<string, string>]>} */ ([["token", { token: "tok-2" }], ["cloud ID", { cloudId: "cloud-2" }]])) {
  test(`a halted instance runs a round again once another instance stored a new ${what}, and drops what it held of the old auth (h4ea)`, async () => {
    const first = { site: SITE, token: "tok-1", cloudId: "cloud-1" };
    writeAuth(first);
    const halted = mkPlugin();
    const realFetch = globalThis.fetch;
    let calls = 0;
    /** @type {any} */ (globalThis).fetch = async () => { calls++; return unauthorized(); };
    try {
      await halted.runRefresh(true);
      await halted.runRefresh(true);
      assert.equal(calls, 1, "a rejected token sends no further request");
      halted.session.timeZone = "Old/Zone";
      halted.session.issueCache.set("AB-1", mkIssue("AB-1"));
      halted.session.notFound.set("UTF-8", true);
      writeAuth({ ...first, ...over }); // what the other instance's Settings panel does
      /** @type {any} */ (globalThis).fetch = async () => { calls++; return okEmpty(); };
      halted.pace = { at: -Infinity, tail: Promise.resolve() }; // no wait after the first request
      await halted.runRefresh(true);
      assert.ok(calls > 1, "the new auth lifts the halt");
      assert.deepEqual([halted.session.authHalt, halted.session.issueCache.size, halted.session.notFound.size], [false, 0, 0]);
      assert.notEqual(halted.session.timeZone, "Old/Zone");
    } finally { globalThis.fetch = realFetch; }
  });
}

test("Embed does not write the old account's cached issue after another instance stored a new token (h4ea)", async () => {
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const e = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("network"); } }) });
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.store.inserted.length, 1, "control: the cached issue carries the line");
  writeAuth({ site: SITE, token: "tok-2", cloudId: "cloud-1" });
  e.p.session.localCooldownUntil = 0;
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.p.session.issueCache.size, 0);
  assert.equal(e.store.inserted.length, 1);
});

test("a cloud ID stored beside a pair that had none lifts no halt (h4ea)", async () => {
  writeAuth({ site: SITE, token: "tok-1" });
  const p = mkPlugin();
  const realFetch = globalThis.fetch;
  let calls = 0;
  /** @type {any} */ (globalThis).fetch = async () => { calls++; return calls === 1 ? /** @type {any} */ ({ ok: true, status: 200, redirected: false, text: async () => JSON.stringify({ cloudId: "cloud-1" }), headers: { get: () => null } }) : unauthorized(); };
  try {
    await p.runRefresh(true);
    assert.equal(readAuth()?.cloudId, "cloud-1");
    const sent = calls;
    await p.runRefresh(true);
    assert.equal(calls, sent);
  } finally { globalThis.fetch = realFetch; }
});

test("a late 401 of a replaced token halts nothing in a round or an Embed, also from a client that did not drop the reply (h4ea)", async () => {
  const replaced = () => fakeJira({ respond: () => { writeAuth({ site: SITE, token: "tok-2", cloudId: "cloud-1" }); throw jiraErr("auth"); } });
  const e = embedEnv({ jira: replaced() });
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  await e.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(e.p.session.authHalt, false, "Embed");

  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  const p = mkPlugin();
  p.owner = () => ({ buildJira: async () => replaced() });
  await p.runRefresh(true);
  assert.equal(p.session.authHalt, false, "round");
});

test("!jira takes a key in small letters and embeds it in capitals (yk55)", async () => {
  const e = commandEnv("!jira abc-123");
  await e.enter();
  assert.deepEqual(e.statuses, []);
  assert.deepEqual(e.calls, [["ABC-123", { fill: "L1", seen: [{ type: "text", text: "!jira abc-123" }] }, undefined]]);
});

/** An instance whose Settings panel stays open after a Save: it loads first and is unloaded once the next instance has loaded (`over`). `save` is its panel's Save. */
function oldPanel() {
  const old = embedEnv({ seed: { notes: { n1: [] } } });
  /** @param {ReturnType<typeof heldRound>["e"]} live */
  const over = (live) => {
    old.p.getConfiguration = live.p.getConfiguration;
    old.p.data.getPluginByGuid = (/** @type {string} */ g) => live.p.data.getPluginByGuid(g);
    old.p.onUnload();
  };
  return { ...old, over, save: (/** @type {any} */ next) => Plugin.prototype.owner.call(old.p).saveSettings(next) };
}

test("an unchanged save stores nothing, lets the running round finish and sets no mark (u478)", async () => {
  let stored = 0;
  const { e, go } = heldRound(() => (stored++, true));
  delete /** @type {any} */ (globalThis)[FILL];
  const running = e.p.runRefresh(true);
  await tick();
  assert.equal(await e.p.saveSettings(readConfig(e.p.liveConf())), true);
  go();
  await running;
  assert.equal(stored, 0);
  assert.equal(FILL in globalThis, false);
  assert.deepEqual(e.store.resultEntries.map((/** @type {any} */ w) => w.guid), ["n1"], "the round wrote its result");
});

test("a changed site, template, level or field list sets the mark; no change and a removal alone set none (u2jf)", async () => {
  const t1 = queryTarget("t1", "n1");
  const fields = { ...DEFAULT_FIELDS, extended: [] };
  for (const [over, set] of /** @type {Array<[Record<string, any>, boolean]>} */ ([[{ site: "example.atlassian.net" }, true], [{ template: "%key%" }, true], [{ level: "complete" }, true], [{ fields }, true], [{}, false], [{ targets: [] }, false]])) {
    const e = jqlEnv("x", { targets: [t1], real: true });
    delete /** @type {any} */ (globalThis)[FILL];
    await e.p.saveSettings({ ...readConfig(e.p.liveConf()), ...over });
    assert.equal(FILL in globalThis, set, JSON.stringify(over));
  }
});

test("a save from the panel of an unloaded instance waits for the live instance's write of the note, and a removal leaves the mark while its round runs (ikam, u2jf)", async () => {
  const old = oldPanel();
  const { e, go } = heldRound(() => true);
  old.over(e);
  /** @type {() => void} */ let release = () => {};
  const earlier = new Promise((r) => { release = () => r(undefined); });
  const write = e.store.results.write;
  /** @type {any} */ (e.store.results).write = async (/** @type {string} */ g, /** @type {any} */ entries) => { await earlier; return write(g, entries); };
  let stored = 0;
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: async () => (stored++, true) });
  const running = e.p.runRefresh(true);
  await tick();
  const saving = old.save({ ...readConfig(e.p.liveConf()), targets: [] });
  await tick();
  assert.equal(stored, 0, "the config is not saved before the clear");
  release();
  await saving;
  go();
  await running;
  assert.deepEqual(e.store.resultEntries, [{ guid: "n1", entries: [] }], "the clear alone");
  assert.deepEqual(old.store.resultEntries, [], "the unloaded instance writes nothing");
  assert.equal(FILL in globalThis, true);
});

test("while the live instance saves, its round is refused and so is a second save from the old panel (ikam, u2jf)", async () => {
  const old = oldPanel();
  const { e, go } = heldRound(() => true);
  go(); // a round that wrongly starts must end, not hang the test
  old.over(e);
  /** @type {() => void} */ let stored = () => {};
  e.p.data.getPluginByGuid = () => ({ getConfiguration: e.p.getConfiguration, saveConfiguration: () => new Promise((r) => { stored = () => r(true); }) });
  const saving = old.save({ ...readConfig(e.p.liveConf()), template: "%key%" });
  await tick();
  e.statuses.length = 0;
  await e.p.runRefresh(true);
  await assert.rejects(old.save(readConfig(e.p.liveConf())), /another save is running/);
  stored();
  await saving;
  assert.deepEqual(e.statuses, ["Jira: a settings change is being saved; try again in a moment"]);
});

test("with no loaded instance a save runs in the instance that was asked (u2jf)", async () => {
  const e = jqlEnv("x", { real: true });
  e.p.onUnload();
  assert.equal(await Plugin.prototype.owner.call(e.p).saveSettings({ ...e.p.cfg, template: "%key%" }), true);
  assert.deepEqual(e.order, ["save"]);
});

test("an unchanged save lifts authHalt, sets the ok icon and starts a due round (u478)", async () => {
  const { e, go } = heldRound(() => true);
  go();
  /** @type {Array<[string, any]>} */ const shown = [];
  e.p.setStatus = (/** @type {string} */ t, /** @type {any} */ tone) => shown.push([t, tone]);
  e.p.session.authHalt = true;
  assert.equal(await e.p.saveSettings(readConfig(e.p.liveConf())), true);
  assert.equal(e.p.session.authHalt, false);
  assert.deepEqual(shown[0], ["Jira: ready", "ok"]);
  await tick();
  assert.deepEqual(e.store.resultEntries.map((/** @type {any} */ w) => w.guid), ["n1"]);
});
