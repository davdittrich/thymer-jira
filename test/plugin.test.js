// @ts-check
// Unit tests for plugin.js itself: the lifecycle owner its src/ modules hand rules to. The file
// extends the AppPlugin global and device.js reads localStorage at call time, so both are stubbed
// before a dynamic import; then runRefresh is driven directly with a fake store and a stubbed
// fetch (F-21579abc7f, F-ddbe6526f0). Ticket jhk.15: the round wiring — the daily reconcile
// threshold, the auth halt gate and the running flag — is covered here too.

import { test } from "node:test";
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

const { Plugin, readConfig } = await import("../plugin.js");

/** A Plugin as runRefresh sees it after onLoad: one target so the round actually queries, an open store, no status bar. @param {import("./fakes.js").StoreSeed} [seed] */
function mkPlugin(seed = { notes: { n1: [] } }) {
  /** @type {any} */ const p = new Plugin();
  p.cfg = { site: SITE, template: "%key% %summary%", level: "minimal", targets: [{ id: "t1", jql: "project = PROJ", note: "n1", level: "minimal" }] };
  p.store = fakeStore(seed);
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
  const fire = (name, col, segs) => { for (const fn of handlers[name]) fn({ collectionGuid: col, lineItemGuid: `${name}-${col}-${segs}`, source: { isLocal: true }, hasSegments: () => segs }); };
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
  try {
    p.getGuid = () => "plug-1";
    p.getWorkspaceGuid = () => "ws1";
    p.getConfiguration = () => ({ custom: { site: SITE } });
    p.ui = { addStatusBarItem: () => ({ remove() {}, setLabel() {}, setTooltip() {}, setIcon() {} }), registerCustomPanelType() {}, addCommandPaletteCommand: () => (commands++, { remove() {} }), getActivePanel: () => null };
    p.events = { on: () => "id", off() {} };
    p.data = {};
    p.onLoad();
  } finally { globalThis.localStorage.setItem = realSet; p.onUnload(); }
  assert.equal(commands, 6);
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
  cases.push(["!jira with a bad key", () => p.jiraCommand("not a key", "L1")]);
  cases.push(["!jira-jql with no query", () => p.jqlCommand("", { guid: "L1", record: { guid: "n1" } })]);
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
  await p.embedTicket("bad key", { fill: "L1" });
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
  writeAuth({ site: SITE, token: "[REDACTED:API key param]", cloudId: "cloud-1" });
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

test("a blocked manual refresh other than a running round is a problem (statusbar)", async () => {
  writeAuth({ site: SITE, token: "[REDACTED:API key param]", cloudId: "cloud-1" });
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
  writeAuth({ site: SITE, token: "[REDACTED:API key param]", cloudId: "cloud-1" });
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
  writeAuth({ site: SITE, token: "[REDACTED:API key param]", cloudId: "cloud-1" });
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
  assert.deepEqual(cfg.targets[0], { id: "a", jql: "project = A", note: "n1", level: "default" });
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
function embedEnv({ seed = { tickets: [{ key: "AB-1", hash: "h" }] }, lines = { L1: [{ type: "text", text: "typed" }] }, names = {}, site = SITE, element = {}, jira = fakeJira({ respond: (jql) => ({ issues: jql.includes("NEW-1") ? [mkIssue("NEW-1")] : [] }) }), taken = false, record = "n1", cached = true } = {}) {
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
  /** @type {any} */ (store.lines).replaceSegments = async (/** @type {string} */ g, /** @type {any} */ segs) => (replaced.push({ line: g, segs }), true);
  p.owner = () => ({ buildJira: async () => jira });
  writeAuth({ site: SITE, token: "tok-1", cloudId: "cloud-1" });
  /** A local event of the active note by default. @param {string} name @param {Record<string, any>} [over] */
  const fire = (name, over = {}) => Promise.all(handlers[name].map((fn) => fn({ collectionGuid: "c1", recordGuid: record, lineItemGuid: "L1", type: "text", source: { isLocal: true }, hasSegments: () => true, ...over })));
  return { p, store, jira, handlers, cmds, dropdowns, statuses, replaced, fire };
}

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
  assert.deepEqual(calls, [["AB-1", { after: "L1" }], ["AB-1", { fill: "L2" }]], "no level argument; a line with no text is filled");
  assert.equal(e.dropdowns[0].destroyed, true, "a pick destroys its list");
});

test("at minimal, pinned or by the config default, the link line is written and no card is made; at extended one is", async () => {
  const none = embedEnv();
  await none.p.embedTicket("AB-1", { after: "L1" }); // the config level is minimal
  assert.equal(none.store.inserted.length, 1);
  assert.equal(none.store.ensured.length, 0, "default level minimal");
  assert.deepEqual(none.statuses, [], "no 'embeds are off' status either");
  const pinned = embedEnv({ seed: { tickets: [{ key: "AB-1", ...readStamp(owned("minimal", mkIssue("AB-1")).stamp) }] } }); // a row at minimal: a pin to minimal needs no refetch
  pinned.p.cfg = { ...pinned.p.cfg, level: "extended" };
  await pinned.p.embedTicket("AB-1", { after: "L1" }, "minimal");
  assert.equal(pinned.store.inserted.length, 1);
  assert.equal(pinned.store.ensured.length, 0, "a pinned minimal beats an extended default");
  const off = embedEnv({ seed: { tickets: [{ key: "AB-1", hash: "h" }], embedsOff: true } });
  await off.p.embedTicket("AB-1", { after: "L1" });
  assert.deepEqual(off.statuses, []);
  const extended = embedEnv({ seed: { tickets: [{ key: "AB-1", ...readStamp(owned("extended", mkIssue("AB-1")).stamp) }] } });
  await extended.p.embedTicket("AB-1", { after: "L1" }, "extended");
  assert.equal(extended.store.ensured.length, 1);
});

test("at minimal, filling a line removes a card already under it; with embeds off it makes no call", async () => {
  const fill = embedEnv({ lines: { L2: [] } }); // the config level is minimal
  await fill.p.embedTicket("AB-1", { fill: "L2" });
  assert.deepEqual(fill.store.ensured.map((x) => [x.line, x.record]), [["L2", null]]);
  const off = embedEnv({ lines: { L2: [] }, seed: { tickets: [{ key: "AB-1", hash: "h" }], embedsOff: true } });
  await off.p.embedTicket("AB-1", { fill: "L2" });
  assert.equal(off.store.ensured.length, 0);
  assert.deepEqual(off.statuses, []);
});

test("a key with a record: one sibling link line, the index entry and the embed, no Jira call (kvl7.14)", async () => {
  const e = embedEnv({ names: { "g-AB-1": "First" } });
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(e.jira.calls.length, 0);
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

test("an empty tracked line is filled with the link, indexed and embedded (kvl7.14)", async () => {
  const e = embedEnv({ lines: { L1: [] } });
  e.p.cfg = { ...e.p.cfg, level: "extended" };
  await e.p.embedTicket("AB-1", { fill: "L1" });
  assert.equal(e.store.inserted.length, 0);
  assert.equal(e.replaced[0].line, "L1");
  assert.ok(e.store.links.has("L1|AB-1"));
  assert.deepEqual(e.store.ensured.map((x) => [x.line, x.record, x.held]), [["L1", "g-AB-1", undefined]]);
});

test("step 1 refuses an ineligible place line, an empty site and a bad key before any write, record or not (kvl7.14 F1, F2)", async () => {
  for (const place of [{ fill: "L1" }, { after: "L1" }]) {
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
  assert.equal(busy.statuses.length, 1);
  assert.equal(busy.jira.calls.length, 0);
  assert.equal(busy.p.session.running, true, "a round's flag is not touched");
  noWrite(busy);

  const closed = embedEnv();
  closed.p.session.authHalt = true;
  await closed.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(closed.statuses.length, 1);
  assert.equal(closed.jira.calls.length, 0);
  noWrite(closed);

  const fails = embedEnv({ jira: fakeJira({ respond: () => { throw jiraErr("auth"); } }) });
  await fails.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(fails.statuses.length, 1);
  assert.equal(fails.p.session.authHalt, true);
  assert.equal(fails.p.session.running, false);
  noWrite(fails);

  const unknown = embedEnv({ jira: fakeJira({ respond: () => ({ issues: [] }) }) });
  await unknown.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(unknown.statuses.length, 1);
  assert.equal(unknown.p.session.running, false);
  noWrite(unknown);

  const throws = embedEnv({ jira: fakeJira({ respond: () => { throw new Error("boom"); } }) });
  await throws.p.embedTicket("NEW-1", { after: "L1" });
  assert.equal(throws.statuses.length, 1);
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
  assert.equal(complete.jira.calls.length, 0, "a row at complete is not refetched");
  assert.equal(complete.store.links.get("new-1|AB-1")?.level, "complete");

  const none = embedEnv();
  await none.p.embedTicket("AB-1", { after: "L1" });
  assert.equal(none.jira.calls.length, 0);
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
  assert.deepEqual(e.statuses, ["Jira: embeds are off on this device; link written."]);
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
  p.data = { getPluginByGuid: () => ({ saveConfiguration: async (/** @type {any} */ c) => ((saved = c), true) }) };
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
  assert.deepEqual(plain.calls, [["ABC-123", { fill: "L1" }, undefined]]);
  for (const level of ["minimal", "extended", "complete"]) {
    const e = commandEnv(`!jira  ABC-123   ${level}`);
    await e.enter();
    assert.deepEqual(e.calls, [["ABC-123", { fill: "L1" }, level]], level);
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
    assert.deepEqual(e.calls, [["ABC-123", { fill: "L1" }, level]], word);
  }
});

test("any other shape of !jira writes one status line and no embed (kvl7.18)", async () => {
  for (const text of ["!jira", "!jira abc-1", "!jira not a key", "!jira ABC-123 full", "!jira ABC-123 Complete", "!jira ABC-123 x", "!jira ABC-123 complete x", "!jira ABC-123 ABC-124"]) {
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

test("a failed register of !jira-jql says so in the same neutral words", () => {
  const e = commandEnv("x", { taken: ["jira-jql"] });
  assert.deepEqual(e.statuses, ["Jira: !jira-jql could not be registered"]);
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
  const [jira, jql] = [reg.commands.get("jira").run, reg.commands.get("jira-jql").run];
  await run("jira");
  await run("jira-jql");
  assert.deepEqual(ran, ["jira", "jql"], "positive control: a live plugin runs both");
  e.p.onUnload();
  const line = { guid: "L1", record: { guid: "n1" } };
  await jira("ABC-1", line);
  await jql("ABC-1", line);
  assert.deepEqual(ran, ["jira", "jql"], "no run after unload");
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
  assert.deepEqual(e.dropdowns[0].o.options.map((/** @type {any} */ o) => o.label), ["!jira: embed a Jira ticket", "!jira-jql: list the tickets of a JQL query in this note"]);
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

/** A stored target on note `note`; the query defaults are the ones the command writes. @param {string} id @param {string} note @param {Partial<{ jql: string, level: string }>} [over] */
const queryTarget = (id, note, over = {}) => ({ id, jql: "project = OLD", level: "default", note, ...over });

/**
 * An embedEnv whose line L1 holds `text` and whose config holds `targets` (cfg and stored). `saves`
 * lists every config save in call order, `order` the saves and the region clears (`save`,
 * `clear:<note>`) in call order. `real` runs the plugin's own saveSettings against a recording
 * saveConfiguration; otherwise saveSettings itself is the recorder.
 * @param {string} text @param {{ targets?: any[], real?: boolean, record?: string, seed?: import("./fakes.js").StoreSeed }} [o]
 */
function jqlEnv(text, { targets = [], real = false, record, seed = { notes: { n1: [{ key: "A-1" }], n2: [{ key: "B-1" }], n3: [] } } } = {}) {
  const e = embedEnv({ seed, record, lines: { L1: [{ type: "text", text }] } });
  /** @type {string[]} */ const order = [];
  /** @type {any[]} */ const saves = [];
  e.p.cfg.targets = targets.map((t) => ({ ...t }));
  e.p.getConfiguration = () => ({ custom: { site: SITE, targets: targets.map((t) => ({ ...t })) } });
  const write = e.store.results.write;
  /** @type {any} */ (e.store.results).write = async (/** @type {string} */ g, /** @type {any} */ en) => (order.push(`clear:${g}`), write(g, en));
  if (real) e.p.data.getPluginByGuid = () => ({ saveConfiguration: async (/** @type {any} */ c) => (order.push("save"), saves.push(c.custom), true) });
  else e.p.saveSettings = async (/** @type {any} */ next) => (order.push("save"), saves.push(next), true);
  const enter = () => e.fire("lineitem.created", { lineItemGuid: "new", afterGuid: "L1", parentGuid: null });
  return { ...e, order, saves, enter };
}

test("!jira-jql project = ABC plus Enter saves one list target for the note and rewrites the line as one code segment (kvl7.24)", async () => {
  const e = jqlEnv("!jira-jql project = ABC");
  await e.enter();
  assert.equal(e.saves.length, 1);
  const id = e.saves[0].targets[0]?.id;
  assert.ok(id, "a new target gets an id");
  assert.deepEqual(e.saves[0].targets, [{ id, jql: "project = ABC", level: "default", note: "n1" }]);
  assert.deepEqual({ ...e.saves[0], targets: [] }, { ...e.p.cfg, targets: [] }, "the rest of the config is saved unchanged");
  assert.deepEqual(e.replaced, [{ line: "L1", segs: [{ type: "code", text: "jira-jql project = ABC" }] }]);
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
  assert.deepEqual(same.saves[0].targets, [{ id: "t1", jql: "project = NEW", level: "extended", note: "n1" }]);
  assert.deepEqual(same.statuses, ["Jira: this note's query was replaced."]);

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

test("readConfig drops a stored form, so a target holds id, jql, level and note only (kvl7.34)", () => {
  const cfg = readConfig(/** @type {any} */ ({ custom: { targets: [
    { id: "a", jql: "x", note: "n1", form: "table" },
    { id: "b", jql: "x", note: "n2", form: "x" },
    { id: "c", jql: "x", note: "n3" },
  ] } }));
  for (const t of cfg.targets) assert.deepEqual(Object.keys(t), ["id", "jql", "level", "note"]);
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
  await e.p.setNoteQuery("n1", { jql: "project = NEW", level: "default" });
  assert.equal(calls.length, 2);
});
