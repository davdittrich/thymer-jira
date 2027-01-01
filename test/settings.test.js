// @ts-check
// Unit tests for the settings screen. Two layers live here: the pure decisions (cloudIdToSave,
// thymer-jira-2zh / audit finding 2 / thymer-jira-bzp) and the real DOM-bound handlers, driven
// through stub document/localStorage globals — Save's auth-before-config order and its restore
// (thymer-jira-840), the identity rule (thymer-jira-map) and the shared-note refusal
// (thymer-jira-kvl7.6) only exist inside those handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cloudIdToSave, openSettings, resolveFieldEntries } from "../src/settings.js";
import { clearAuth, identityChanged, sessionAuth, readAuth, writeAuth } from "../src/device.js";
import { makeTarget } from "../src/issue.js";
import { JiraError } from "../src/jira.js";
import { NOT_FOUND_TTL_MS } from "../src/paste.js";
import { expiring } from "../src/store.js";

const STORED_A = { site: "old.atlassian.net", token: "tokA", cloudId: "cloud-A" };
const SITE_A = "old.atlassian.net";
const SITE_B = "new.atlassian.net";

test("the same site keeps the typed cloudId, or falls back to the stored one", () => {
  assert.equal(cloudIdToSave(STORED_A, SITE_A, "cloud-A2", "cloud-A"), "cloud-A2");
  assert.equal(cloudIdToSave(STORED_A, SITE_A, "", "cloud-A"), "cloud-A");
});

test("a changed identity keeps only a value typed away from the panel-open initial", () => {
  // The field still shows the stale initial: "" forces tenant_info re-resolution for site B.
  assert.equal(cloudIdToSave(STORED_A, SITE_B, "cloud-A", "cloud-A"), "");
  // A pasted cloud for the new site is fresh intent and survives.
  assert.equal(cloudIdToSave(STORED_A, SITE_B, "cloud-B", "cloud-A"), "cloud-B");
});

test("a device with no stored auth starts from an empty field", () => {
  assert.equal(cloudIdToSave(null, SITE_B, "", ""), "");
  assert.equal(cloudIdToSave(null, SITE_B, "cloud-B", ""), "cloud-B");
});

// ---------------------------------------------------------------- handler harness
// openSettings draws with document.createElement and device.js stores through localStorage;
// both are globals read at call time, so these stubs make the real handlers runnable here.

class FakeEl {
  /** @param {string} tag */
  constructor(tag) {
    this.tag = tag;
    this.value = ""; // every real input has a value, even one the screen never filled in
    /** @type {Array<any>} */ this.children = [];
  }
  /** @param {...any} kids */
  append(...kids) { this.children.push(...kids); }
  /** @param {...any} kids */
  replaceChildren(...kids) { this.children = [...kids]; }
  focus() { /** @type {any} */ (globalThis.document).activeElement = this; }
}
globalThis.document = /** @type {any} */ ({ createElement: (/** @type {string} */ tag) => new FakeEl(tag) });

/** A localStorage stand-in over a Map. */
function memStorage() {
  /** @type {Map<string, string>} */ const m = new Map();
  return { getItem: (/** @type {string} */ k) => m.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => { m.set(k, String(v)); }, removeItem: (/** @type {string} */ k) => { m.delete(k); } };
}
globalThis.localStorage = /** @type {any} */ (memStorage());

/** Lets the promise chain a button handler started run to completion. */
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); };

/** Every element under `root` matching `pred`, in tree order. @param {any} root @param {(el: any) => boolean} pred @returns {any[]} */
function findAll(root, pred) {
  /** @type {any[]} */ const out = [];
  const walk = (/** @type {any} */ el) => {
    if (pred(el)) out.push(el);
    for (const c of el.children ?? []) if (c && typeof c === "object") walk(c);
  };
  walk(root);
  return out;
}

/** The button whose visible text is exactly `text`. */
const button = (/** @type {any} */ root, /** @type {string} */ text) => findAll(root, (el) => el.tag === "button" && el.textContent === text)[0];
/** The input carrying the given ariaLabel. */
const inputByLabel = (/** @type {any} */ root, /** @type {string} */ label) => findAll(root, (el) => el.tag === "input" && el.ariaLabel === label)[0];

/** The text a row shows after `name`, in its Note and Form lines. @param {any} root @param {string} name @returns {string[]} */
const shown = (root, name) => findAll(root, (el) => el.tag === "label" && el.children[0] === `${name} `).map((el) => el.children[1].textContent);

/**
 * Opens the real settings screen against stub owners; returns the tree and its recorders.
 * @param {{ cfg?: any, storedTargets?: () => any[], saveSettings?: (next: any) => Promise<boolean>, buildJira?: any, savedSite?: () => string, openNote?: () => string | null, noteName?: (guid: string) => string }} [opts]
 */
async function openPanel(opts = {}) {
  /** @type {string[]} */ const statuses = [];
  /** The messages marked as no problem, for the status bar icon. @type {string[]} */ const oks = [];
  /** The tone each message was sent with, in order. @type {Array<string | undefined>} */ const tones = [];
  const session = { issueCache: new Map([["AB-1", { key: "AB-1", fields: { summary: "s" } }]]), notFound: (() => { const n = expiring(NOT_FOUND_TTL_MS); n.set("UTF-8", true); return n; })(), lastIssue: null, timeZone: /** @type {any} */ ("UTC"), authHalt: false, localCooldownUntil: 0, running: false };
  const owner = {
    // A fresh object per read, as readConfig answers; storedTargets and savedSite override one part of the live config.
    stored: () => {
      const base = opts.cfg ?? { site: SITE_A, template: "%key% %summary%", level: "minimal", targets: [] };
      return { ...base, site: opts.savedSite?.() ?? base.site, targets: opts.storedTargets?.() ?? base.targets };
    },
    buildJira: opts.buildJira ?? (async () => ({ cloudId: "cloud-1", me: async () => ({ displayName: "Dee" }) })),
    saveSettings: opts.saveSettings ?? (async () => true),
    openNote: opts.openNote ?? (() => null),
    noteName: opts.noteName ?? ((/** @type {string} */ g) => `Note ${g}`),
    describe: (/** @type {any} */ e) => `Jira: ${String(e?.message ?? e)}`,
    setStatus: (/** @type {string} */ t, /** @type {string | undefined} */ tone) => { statuses.push(t); tones.push(tone); if (tone === "ok") oks.push(t); },
  };
  const root = new FakeEl("div");
  await openSettings(owner, /** @type {any} */ ({ getElement: () => root, setTitle: () => {} }), /** @type {any} */ (session));
  return { root, session, statuses, oks, tones };
}

/** Types into a field and fires its input handler. @param {any} el @param {string} v */
const type = (el, v) => { el.value = v; el.oninput?.(); };
/** Picks a select value and fires its change handler. @param {any} el @param {string} v */
const pick = (el, v) => { el.value = v; el.onchange?.(); };

// ---------------------------------------------------------------- u47: the buttons run at all

test("a clicked Save and Test connection actually reach their handlers (u47)", async () => {
  clearAuth();
  let saves = 0;
  const a = await openPanel({ saveSettings: async () => (saves++, true) });
  type(inputByLabel(a.root, "API token"), "tok-new");
  button(a.root, "Save").onclick();
  await flush();
  assert.equal(saves, 1); // the click used to void an uncalled async IIFE and reach nothing

  const b = await openPanel();
  type(inputByLabel(b.root, "API token"), "t1"); // no stored auth: Test needs a typed token too
  button(b.root, "Test connection").onclick();
  await flush();
  assert.ok(b.statuses.includes("Connected as Dee."), `expected the connected line, got ${JSON.stringify(b.statuses)}`);
});

test("a success message is marked ok for the status bar, an error is not (statusbar)", async () => {
  clearAuth();
  const a = await openPanel();
  type(inputByLabel(a.root, "API token"), "t1");
  button(a.root, "Test connection").onclick();
  await flush();
  button(a.root, "Save").onclick();
  await flush();
  assert.deepEqual(a.oks, ["Connected as Dee.", "Settings saved."]);
  clearAuth();
  const b = await openPanel();
  button(b.root, "Test connection").onclick(); // no token typed
  await flush();
  assert.deepEqual(b.statuses, ["Enter the site and a token first."]);
  assert.deepEqual(b.oks, []);
});

// ---------------------------------------------------------------- map: one identity rule

test("identityChanged is the one identity rule (map)", () => {
  const stored = { site: SITE_A, token: "t1" };
  assert.equal(identityChanged(null, SITE_A, "t1"), true); // no stored pair: a first identity
  assert.equal(identityChanged(stored, SITE_A, "t1"), false); // same site, same token: nothing changed
  assert.equal(identityChanged(stored, SITE_B, "t1"), true); // site change
  assert.equal(identityChanged(stored, SITE_A, "t2"), true); // token change
  assert.equal(identityChanged({ site: `https://${SITE_A}/`, token: "t1" }, SITE_A, "t1"), false); // the stored site normalizes before the compare
});

test("a changed cloud ID alone is an identity change (F-72373fc99a)", () => {
  const stored = { site: SITE_A, token: "t1", cloudId: "cloud-A" };
  assert.equal(identityChanged(stored, SITE_A, "t1", "cloud-A"), false); // the same effective ID changes nothing
  assert.equal(identityChanged(stored, SITE_A, "t1", "cloud-B"), true); // a wrong org's negative cache clears when the right cloud ID arrives
  assert.equal(identityChanged(stored, SITE_A, "t1"), false); // a caller with no effective cloud ID keeps the site-and-token rule
});

test("Test connection resets the session only when the identity changes (map)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "t1", cloudId: "cloud-1" });
  const a = await openPanel(); // same site, empty token field: the stored pair stays the identity
  button(a.root, "Test connection").onclick();
  await flush();
  sessionAuth(a.session);
  assert.equal(a.session.timeZone, "UTC"); // caches survive an unchanged identity
  assert.equal(a.session.issueCache.size, 1);
  assert.equal(a.session.notFound.size, 1);

  const b = await openPanel();
  sessionAuth(b.session); // the plugin used the stored pair before the test
  type(inputByLabel(b.root, "API token"), "t2");
  button(b.root, "Test connection").onclick();
  await flush();
  sessionAuth(b.session); // the next gate read of the plugin
  assert.equal(b.session.timeZone, null); // a new token re-reads timeZone from me()…
  assert.equal(b.session.issueCache.size, 0); // …and drops the old org's cached issues (thymer-jira-xis)
  assert.equal(b.session.notFound.size, 0);
});

// ------------------------------------------- F-4d942235e8: Test connection and the stale cloud ID

test("Test connection for a new site drops the stale cloud ID and stores the new one (F-4d942235e8)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "t1", cloudId: "cloud-A" });
  /** @type {any[]} */ const asked = [];
  const a = await openPanel({ buildJira: async (/** @type {any} */ arg) => (asked.push(arg), { cloudId: "cloud-B", me: async () => ({ displayName: "Dee" }) }) });
  // The user switches Site to B and presses Test connection without clearing the Cloud ID field.
  type(inputByLabel(a.root, "Site"), SITE_B);
  button(a.root, "Test connection").onclick();
  await flush();
  assert.equal(asked[0].cloudId, undefined); // the untouched field is not intent for a new site: me() must resolve B's cloud ID
  assert.deepEqual(readAuth(), { site: SITE_B, token: "t1", cloudId: "cloud-B" }); // the stored pair belongs to B, links and data agree
});

// ------------------------------------------------- F-9a2b1beb9f: the status line is announced

test("the settings status paragraph is a live region (F-9a2b1beb9f)", async () => {
  const a = await openPanel();
  const live = findAll(a.root, (/** @type {any} */ el) => el.tag === "p" && el.role === "status");
  assert.equal(live.length, 1); // Test connection and Save results reach screen readers
});

// ---------------------------------------------------------------- kvl7.6: one result note per target

test("Save refuses two targets on one note, then saves with distinct notes (kvl7.6)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-a", cloudId: "cloud-1" });
  let saves = 0;
  /** @type {any[]} */ const saved = [];
  /** @type {string | null} */ let open = "n1";
  const { root, statuses } = await openPanel({ saveSettings: async (next) => (saves++, saved.push(next), true), openNote: () => open });
  button(root, "Add query").onclick();
  button(root, "Add query").onclick();
  const jqls = findAll(root, (el) => el.tag === "input" && el.ariaLabel === "JQL");
  assert.equal(jqls.length, 2);
  type(jqls[0], "project = A");
  type(jqls[1], "project = B");
  const uses = () => findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note");
  uses()[0].onclick();
  uses()[1].onclick(); // both rows take the same open note
  button(root, "Save").onclick();
  await flush();
  assert.equal(saves, 0); // refused before any write: two queries on one note would fight over its region
  assert.match(statuses.at(-1) ?? "", /Two queries share one note — give each query its own note before saving\./);
  assert.deepEqual(readAuth(), { site: SITE_A, token: "tok-a", cloudId: "cloud-1" }); // nothing was touched

  open = "n2";
  uses()[1].onclick(); // the second row takes another note
  button(root, "Save").onclick();
  await flush();
  assert.equal(saves, 1);
  assert.deepEqual(saved[0].targets.map((/** @type {any} */ t) => [t.jql, t.note, t.level]), [["project = A", "n1", "default"], ["project = B", "n2", "default"]]);
  assert.equal("collection" in saved[0].targets[0], false);
});

test("Save refuses a target without a note or without a JQL (kvl7.6)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-a", cloudId: "cloud-1" });
  let saves = 0;
  const { root, statuses } = await openPanel({ saveSettings: async () => (saves++, true) });
  button(root, "Add query").onclick();
  type(findAll(root, (el) => el.tag === "input" && el.ariaLabel === "JQL")[0], "project = A"); // a JQL and no note
  button(root, "Save").onclick();
  await flush();
  assert.equal(saves, 0);
  assert.match(statuses.at(-1) ?? "", /A query is missing its JQL or its note — complete it or select Remove before saving\./);
});

test("Use the open note writes the guid owner.openNote() returned, shows its name, and says so when none is open (kvl7.6)", async () => {
  /** @type {string | null} */ let open = null;
  const { root, statuses } = await openPanel({ openNote: () => open, noteName: (g) => (g === "n7" ? "Sprint 7" : "") });
  button(root, "Add query").onclick();
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  assert.match(statuses.at(-1) ?? "", /no open note/i); // nothing is open: note stays unchanged
  assert.equal(shown(root, "Note")[0], "No note chosen");
  open = "n7";
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  assert.equal(shown(root, "Note")[0], "Sprint 7");
});

test("a target's level select offers default first and a new target starts on default (kvl7.6)", async () => {
  const { root } = await openPanel();
  button(root, "Add query").onclick();
  const sel = findAll(root, (el) => el.tag === "select" && el.ariaLabel === "Query level")[0];
  assert.deepEqual(sel.children.map((/** @type {any} */ o) => o.value), ["default", "minimal", "extended", "complete"]);
  assert.equal(sel.children.find((/** @type {any} */ o) => o.selected).value, "default");
  assert.equal(findAll(root, (el) => el.ariaLabel === "Collection").length, 0); // no collection picker remains
});

// ---------------------------------------------------------------- 840: auth lands before the config

test("Save puts the new auth on the device before the config is saved (840)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-old", cloudId: "cloud-old" });
  /** @type {any} */ let authAtSave = null;
  const { root } = await openPanel({ saveSettings: async () => (authAtSave = readAuth(), true) });
  type(inputByLabel(root, "API token"), "tok-new");
  button(root, "Save").onclick();
  await flush();
  // Thymer reloads every device when the config saves; a reloaded plugin must never meet the
  // old token next to the new site — so writeAuth ran first and the save sees the new pair.
  assert.equal(authAtSave?.token, "tok-new");
  assert.equal(readAuth()?.token, "tok-new");
});

test("a refused save restores the previous auth (840)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-old", cloudId: "cloud-old" });
  const { root, statuses } = await openPanel({ saveSettings: async () => false });
  type(inputByLabel(root, "API token"), "tok-new");
  button(root, "Save").onclick();
  await flush();
  assert.deepEqual(readAuth(), { site: SITE_A, token: "tok-old", cloudId: "cloud-old" });
  assert.equal(statuses.at(-1), "Thymer refused to save the configuration; the settings stay as they were. A note emptied by this Save fills again with the next round, or with Jira: Refresh now.");
});

test("a throwing save restores the auth and reports the error (840)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-old", cloudId: "cloud-old" });
  const { root, statuses } = await openPanel({ saveSettings: async () => { throw new Error("boom"); } });
  type(inputByLabel(root, "API token"), "tok-new");
  button(root, "Save").onclick();
  await flush();
  assert.deepEqual(readAuth(), { site: SITE_A, token: "tok-old", cloudId: "cloud-old" });
  assert.equal(statuses.at(-1), "Jira: boom");
});

test("a failed save on a device with no stored auth clears what it wrote (840)", async () => {
  clearAuth();
  const { root } = await openPanel({ saveSettings: async () => false });
  type(inputByLabel(root, "API token"), "tok-new");
  button(root, "Save").onclick();
  await flush();
  assert.equal(readAuth(), null); // the restore path clears instead of writing back a pair there never was
});

test("a failing token store keeps its existing status line (840)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-old" });
  const real = globalThis.localStorage;
  globalThis.localStorage = /** @type {any} */ ({ getItem: real.getItem, setItem: () => { throw new Error("quota"); }, removeItem: real.removeItem });
  try {
    const { root, statuses } = await openPanel();
    type(inputByLabel(root, "API token"), "tok-new");
    button(root, "Save").onclick();
    await flush();
    assert.equal(statuses.at(-1), "The token was not stored on this device; nothing was saved.");
  } finally {
    globalThis.localStorage = real;
  }
});
// ---------------------------------------------------------------- by7.6: late writers lose to Clear token

/** A promise and its resolver, for holding a handler mid-await. */
const gate = () => { let open = () => {}; const p = new Promise((r) => { open = () => r(undefined); }); return { p, open: () => open() }; };

test("a Test connection that resolves after Clear token stores nothing (thymer-jira-by7.6)", async () => {
  writeAuth(STORED_A);
  const g = gate();
  const a = await openPanel({ cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: [] }, buildJira: async () => ({ cloudId: "cloud-A", me: async () => (await g.p, { displayName: "Dee" }) }) });
  button(a.root, "Test connection").onclick();
  await flush();
  button(a.root, "Clear token").onclick();
  g.open();
  await flush();
  assert.equal(readAuth(), null); // the old pair used to come back after me() resolved
});

test("a Clear token during a first Test connection leaves no token stored (uwio)", async () => {
  clearAuth();
  const g = gate();
  const a = await openPanel({ cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: [] }, buildJira: async () => ({ cloudId: "cloud-A", me: async () => (await g.p, { displayName: "Dee" }) }) });
  inputByLabel(a.root, "API token").value = "typed-token"; // nothing stored: the token comes from the field
  button(a.root, "Test connection").onclick();
  await flush();
  clearAuth(); // the command palette's Clear token: nothing to remove, yet it states intent
  g.open();
  await flush();
  assert.equal(readAuth(), null);
  assert.ok(a.statuses.some((s) => /changed during the test/.test(s)), JSON.stringify(a.statuses));
});

test("a failed Save after Clear token does not restore the old pair (thymer-jira-by7.6)", async () => {
  writeAuth(STORED_A);
  const g = gate();
  const a = await openPanel({ cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: [] }, saveSettings: async () => (await g.p, false) });
  button(a.root, "Save").onclick();
  await flush();
  button(a.root, "Clear token").onclick();
  g.open();
  await flush();
  assert.equal(readAuth(), null);
});

test("Clear token then Save keeps a pasted cloud ID, and a later site change drops it (thymer-jira-22s.3)", async () => {
  clearAuth();
  writeAuth(STORED_A);
  const { root } = await openPanel();
  button(root, "Clear token").onclick();
  type(inputByLabel(root, "API token"), "tok-2");
  type(inputByLabel(root, "Cloud ID"), "cloud-A");
  button(root, "Save").onclick();
  await flush();
  assert.equal(readAuth()?.cloudId, "cloud-A");
  assert.equal(button(root, "Clear token").hidden, false, "a stored pair shows Clear token again");
  type(inputByLabel(root, "Site"), SITE_B);
  button(root, "Save").onclick();
  await flush();
  assert.equal(readAuth()?.cloudId ?? "", "", "the untouched field is the old site's cloud ID");

  clearAuth(); // Test connection that stores a pair shows Clear token too
  const b = await openPanel();
  assert.equal(button(b.root, "Clear token").hidden, true);
  type(inputByLabel(b.root, "API token"), "t1");
  button(b.root, "Test connection").onclick();
  await flush();
  assert.equal(button(b.root, "Clear token").hidden, false);
});

test("a second click while Test connection runs starts nothing (d75)", async () => {
  clearAuth();
  let builds = 0;
  /** @type {() => void} */ let release = () => {};
  const gate = new Promise((/** @type {(v?: unknown) => void} */ r) => { release = r; });
  const a = await openPanel({ buildJira: async () => { builds++; await gate; return { cloudId: "cloud-1", me: async () => ({ displayName: "Dee" }) }; } });
  type(inputByLabel(a.root, "API token"), "t1");
  const btn = button(a.root, "Test connection");
  btn.onclick();
  btn.onclick();
  release();
  await flush();
  assert.equal(builds, 1);
  assert.ok(a.statuses.includes("Connected as Dee.") && !a.statuses.some((s) => /changed during the test/.test(s)), JSON.stringify(a.statuses));
});

test("a cloud ID a round stores during Test connection does not fail the test; a Clear still does (yz8)", async () => {
  const me = async () => ({ displayName: "Dee" });
  writeAuth({ site: SITE_A, token: "t1" });
  const a = await openPanel({ buildJira: async () => { writeAuth({ site: SITE_A, token: "t1", cloudId: "cloud-1" }); return { cloudId: "cloud-1", me }; } });
  button(a.root, "Test connection").onclick();
  await flush();
  assert.ok(a.statuses.includes("Connected as Dee."), JSON.stringify(a.statuses));
  writeAuth({ site: SITE_A, token: "t1" });
  const b = await openPanel({ buildJira: async () => { clearAuth(); return { cloudId: "cloud-1", me }; } });
  button(b.root, "Test connection").onclick();
  await flush();
  assert.ok(b.statuses.some((s) => /stored token changed/.test(s)), JSON.stringify(b.statuses));
});

/** Presses Save with a changed level and holds its field lookup. @param {string} [typed] a token typed into the field */
async function heldSave(typed) {
  const g = gate();
  /** @type {any[]} */ const saved = [];
  const p = await openPanel({ saveSettings: async (next) => (saved.push(next), true), buildJira: async () => ({ cloudId: "cloud-A", fields: async () => (await g.p, KNOWN) }) });
  if (typed) type(inputByLabel(p.root, "API token"), typed);
  type(inputByLabel(p.root, "Fields extended"), "Priority");
  button(p.root, "Save").onclick();
  await flush();
  return { ...p, saved, reply: async () => { g.open(); await flush(); } };
}
const REFUSED = "The stored token changed during the save; nothing was saved.";

test("a Clear token while Save waits for the field list stores nothing (security guard, dors)", async () => {
  writeAuth(STORED_A);
  const a = await heldSave();
  button(a.root, "Clear token").onclick();
  await a.reply();
  assert.equal(readAuth(), null);
  assert.deepEqual(a.saved, []);
  assert.equal(a.statuses.at(-1), REFUSED);
});

test("a Clear token during a first Save leaves no typed token stored (security guard, dors)", async () => {
  clearAuth();
  const a = await heldSave("tok-1");
  clearAuth(); // the command: nothing to remove, yet it states intent
  await a.reply();
  assert.equal(readAuth(), null);
  assert.deepEqual(a.saved, []);
  assert.equal(a.statuses.at(-1), REFUSED);
});

test("a token stored while Save waits for the field list is not overwritten (security guard, dors)", async () => {
  writeAuth(STORED_A);
  const a = await heldSave();
  writeAuth({ ...STORED_A, token: "tok-1" });
  await a.reply();
  assert.equal(readAuth()?.token, "tok-1");
  assert.deepEqual(a.saved, []);
  assert.equal(a.statuses.at(-1), REFUSED);
});

// ---------------------------------------------------------------- kvl7.22: the fields of each level

const KNOWN = [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }, { id: "labels", name: "Labels" }, { id: "priority", name: "Priority" }, { id: "customfield_10016", name: "Story Points" }];

/** Opens the panel with a counting fake client; `fieldsImpl` answers fields(). @param {() => Promise<any>} [fieldsImpl] */
async function fieldsPanel(fieldsImpl = async () => KNOWN) {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-fields", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  let fieldCalls = 0;
  const p = await openPanel({ saveSettings: async (next) => (saved.push(next), true), buildJira: async () => ({ cloudId: "cloud-1", me: async () => ({}), fields: async () => (fieldCalls++, fieldsImpl()) }) });
  return { ...p, saved, calls: () => fieldCalls };
}

test("resolveFieldEntries matches an id first, then a name ignoring case, and keeps a custom id with a warning (kvl7.22)", () => {
  assert.deepEqual(resolveFieldEntries("labels, story points", KNOWN), { list: [{ id: "labels", name: "Labels" }, { id: "customfield_10016", name: "Story Points" }], warnings: [] });
  const kept = resolveFieldEntries("customfield_10010", KNOWN);
  assert.deepEqual("list" in kept && kept.list, [{ id: "customfield_10010", name: "customfield_10010" }]);
  assert.match("warnings" in kept ? kept.warnings[0] : "", /customfield_10010/);
  assert.deepEqual(resolveFieldEntries("Labels, nope", KNOWN), { refused: "nope" });
  assert.deepEqual(resolveFieldEntries(" , ", KNOWN), { list: [], warnings: [] }, "empty entries vanish");
});

const TWO_TEAMS = [{ id: "customfield_1", name: "Team" }, { id: "customfield_2", name: "Team" }, { id: "summary", name: "Summary" }];

test("resolveFieldEntries keeps the stored id of a doubled name on a later edit (sekf)", () => {
  const stored = [{ id: "customfield_2", name: "Team" }];
  assert.deepEqual(resolveFieldEntries("Team, Summary", TWO_TEAMS, stored), { list: [{ id: "customfield_2", name: "Team" }, { id: "summary", name: "Summary" }], warnings: [] });
});

test("resolveFieldEntries gives each stored field once, so a doubled name keeps both (sekf)", () => {
  const stored = [{ id: "customfield_1", name: "Team" }, { id: "customfield_2", name: "Team" }];
  assert.deepEqual(resolveFieldEntries("Team, Team", TWO_TEAMS, stored), { list: [{ id: "customfield_1", name: "Team" }, { id: "customfield_2", name: "Team" }], warnings: [] });
});

test("resolveFieldEntries ignores a stored id the site no longer lists, and resolves the name in known (sekf)", () => {
  const stored = [{ id: "customfield_9", name: "Team" }];
  assert.deepEqual(resolveFieldEntries("Team", TWO_TEAMS, stored), { list: [{ id: "customfield_1", name: "Team" }], warnings: [] });
});

test("Save resolves a changed input once through fields(): Story Points becomes its id (kvl7.22)", async () => {
  const { root, saved, calls } = await fieldsPanel();
  type(inputByLabel(root, "Fields extended"), "Priority, Story Points");
  button(root, "Save").onclick();
  await flush();
  assert.equal(calls(), 1);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].fields.extended, [{ id: "priority", name: "Priority" }, { id: "customfield_10016", name: "Story Points" }]);
});

test("Save keeps a customfield_<digits> that the list lacks, with a warning (kvl7.22)", async () => {
  const { root, saved, statuses } = await fieldsPanel();
  type(inputByLabel(root, "Fields complete"), "customfield_10010");
  button(root, "Save").onclick();
  await flush();
  assert.deepEqual(saved[0].fields.complete, [{ id: "customfield_10010", name: "customfield_10010" }]);
  assert.match(statuses.at(-1) ?? "", /^Saved\. Warning: .*customfield_10010/);
});

test("Save refuses an unmatched entry by name and writes nothing (kvl7.22)", async () => {
  const { root, saved, statuses } = await fieldsPanel();
  type(inputByLabel(root, "Fields minimal"), "Summary, nope");
  button(root, "Save").onclick();
  await flush();
  assert.equal(saved.length, 0);
  assert.match(statuses.at(-1) ?? "", /"nope"/);
  assert.deepEqual(readAuth()?.cloudId, "cloud-1", "no auth write either");
});

test("a failed fields() call refuses Save of changed inputs with describe(err) (kvl7.22)", async () => {
  const { root, saved, statuses } = await fieldsPanel(async () => { throw new Error("gateway down"); });
  type(inputByLabel(root, "Fields minimal"), "Summary, Labels");
  button(root, "Save").onclick();
  await flush();
  assert.equal(saved.length, 0);
  assert.equal(statuses.at(-1), "Jira: gateway down");
});

test("unchanged field inputs make no fields() call and save the stored sets (kvl7.22)", async () => {
  const { root, saved, calls } = await fieldsPanel(async () => { throw new Error("must not be called"); });
  button(root, "Save").onclick();
  await flush();
  assert.equal(calls(), 0);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].fields.minimal.map((/** @type {any} */ f) => f.name), ["Summary", "Status"]);
});

test("the inputs open with each level's names and a preview line shows the effective list of each level (kvl7.22)", async () => {
  const { root } = await openPanel();
  assert.equal(inputByLabel(root, "Fields minimal").value, "Summary, Status");
  assert.equal(inputByLabel(root, "Fields extended").value, "Priority, Assignee, Description");
  assert.equal(inputByLabel(root, "Fields complete").value, "Comments");
  const preview = () => findAll(root, (el) => el.tag === "p" && String(el.textContent ?? "").startsWith("minimal:"))[0].textContent;
  assert.equal(preview(), "minimal: Summary, Status\nextended: Summary, Status, Priority, Assignee, Description\ncomplete: Summary, Status, Priority, Assignee, Description, Comments");
  type(inputByLabel(root, "Fields extended"), "Labels");
  assert.equal(preview().split("\n")[1], "extended: Summary, Status, Labels");
});

// ---------------------------------------------------------------- kvl7.24: the panel merge

/** @param {string} id @param {string} note @param {string} [form] */
const target = (id, note, form = "list") => ({ id, jql: `project = ${id}`, level: "default", note, form });

/** A panel opened over `stored` (the config at open); `later()` is what the stored config holds at Save. @param {any[]} stored @param {() => any[]} [later] */
async function mergePanel(stored, later = () => stored) {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-test", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  let reads = 0;
  const p = await openPanel({
    cfg: { site: SITE_A, template: "%key% %summary%", level: "minimal", targets: stored.map((t) => ({ ...t })) },
    storedTargets: () => (reads++, later().map((t) => ({ ...t }))),
    saveSettings: async (next) => (saved.push(next), true),
  });
  return { ...p, saved, reads: () => reads };
}

test("a target's form shows as text in its row and survives Save; a new target is a list (kvl7.25)", async () => {
  const p = await mergePanel([target("t1", "n1", "table")]);
  const forms = () => shown(p.root, "Form");
  assert.deepEqual(forms(), ["table"]);
  button(p.root, "Add query").onclick();
  assert.deepEqual(forms(), ["table", "list"]);
  button(p.root, "Save").onclick();
  await flush();
  assert.deepEqual(p.saved[0].targets, [target("t1", "n1", "table")], "the empty new row goes quietly, the table row keeps its form");
});

test("Save keeps a target a line command stored while the panel was open (F24-2, kvl7.24)", async () => {
  /** @type {any[]} */ let stored = [target("t1", "n1")];
  const p = await mergePanel(stored, () => stored);
  assert.equal(p.reads(), 1, "one read at open, which the panel draws");
  stored = [target("t1", "n1"), target("cmd", "n9")]; // the command saves while the panel is open
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(p.reads(), 3, "read at Save for the merge, and again after it for the next baseline");
  assert.deepEqual(p.saved[0].targets.map((/** @type {any} */ t) => t.id), ["t1", "cmd"]);
});

test("Save keeps a target that is stored while the field lookup runs (data-loss guard, ub82)", async () => {
  let stored = [target("t1", "n1")];
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-test", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  const p = await openPanel({
    cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: stored },
    storedTargets: () => stored,
    saveSettings: async (next) => (saved.push(next), true),
    buildJira: async () => ({ cloudId: "cloud-1", fields: async () => { stored = [...stored, target("cmd", "n9")]; return KNOWN; } }),
  });
  type(inputByLabel(p.root, "Fields extended"), "Priority");
  button(p.root, "Save").onclick();
  await flush();
  assert.deepEqual(saved[0]?.targets.map((/** @type {any} */ t) => t.id), ["t1", "cmd"]);
});

test("a query that a command replaced while the panel was open stays when its row is unedited; an edited row wins (data-loss guard, ub82)", async () => {
  const replaced = { ...target("t1", "n1", "table"), jql: "project = NEW" };
  for (const edit of [false, true]) {
    let stored = [target("t1", "n1")];
    const p = await mergePanel(stored, () => stored);
    stored = [replaced];
    if (edit) type(inputByLabel(p.root, "JQL"), "project = MINE");
    button(p.root, "Save").onclick();
    await flush();
    assert.deepEqual(p.saved[0].targets, [edit ? { ...target("t1", "n1"), jql: "project = MINE" } : replaced]);
  }
});

test("a second Save in the same panel keeps a target that the first one added, once (ub82)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-test", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  const { root } = await openPanel({
    cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: [] },
    storedTargets: () => saved.at(-1)?.targets ?? [],
    saveSettings: async (next) => (saved.push(next), true),
    openNote: () => "n5",
  });
  button(root, "Add query").onclick();
  type(inputByLabel(root, "JQL"), "project = ADDED");
  button(root, "Use the open note").onclick();
  for (let i = 0; i < 2; i++) { button(root, "Save").onclick(); await flush(); }
  assert.deepEqual(saved.map((n) => n.targets.length), [1, 1], "the second Save is neither refused nor doubled");
});

test("Save of an unchanged panel over a stored target without an id saves it once and is not refused (kvl7.30)", async () => {
  /** @type {any} */ (globalThis).AppPlugin ??= class {};
  const { readConfig } = await import("../plugin.js");
  const conf = /** @type {any} */ ({ custom: { targets: [{ jql: "project = X", note: "n1" }] } });
  const p = await mergePanel(readConfig(conf).targets, () => readConfig(conf).targets);
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(p.saved.length, 1, "Save was not refused");
  assert.equal(p.saved[0].targets.length, 1);
});

test("a target removed in the panel stays removed although the stored config still holds it (F24-2, kvl7.24)", async () => {
  const stored = [target("t1", "n1"), target("t2", "n2")];
  let live = stored;
  const p = await mergePanel(stored, () => live);
  live = [...stored, target("cmd", "n9")]; // stored while the panel is open
  button(p.root, "Remove").onclick(); // the first row, t1
  button(p.root, "Save").onclick();
  await flush();
  assert.deepEqual(p.saved[0].targets.map((/** @type {any} */ t) => t.id), ["t2", "cmd"]);
});

/** A panel whose stored config is what the last Save wrote; `store()` changes it the way a line command does. `hold` runs while a save is pending. @param {any[]} initial @param {() => Promise<unknown>} [hold] */
async function savingPanel(initial, hold = async () => {}) {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok-1", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  let stored = initial;
  const p = await openPanel({
    cfg: { site: SITE_A, template: "%key%", level: "minimal", targets: initial },
    storedTargets: () => stored,
    saveSettings: async (next) => { await hold(); saved.push(structuredClone(next)); stored = structuredClone(next.targets); return true; },
    openNote: () => "n5",
  });
  const save = async () => { button(p.root, "Save").onclick(); await flush(); };
  return { ...p, saved, save, store: (/** @type {any[]} */ next) => { stored = next; } };
}

test("a row added, saved and removed stays removed at the next Save (5yry)", async () => {
  const p = await savingPanel([]);
  button(p.root, "Add query").onclick();
  type(inputByLabel(p.root, "JQL"), "project = ADDED");
  button(p.root, "Use the open note").onclick();
  await p.save();
  button(p.root, "Remove").onclick();
  await p.save();
  assert.deepEqual(p.saved[1].targets, []);
});

test("a level changed, saved and changed back is saved (data-loss guard, 5yry)", async () => {
  const p = await savingPanel([target("t1", "n1")]);
  const level = () => findAll(p.root, (el) => el.tag === "select" && el.ariaLabel === "Query level")[0];
  pick(level(), "complete");
  await p.save();
  pick(level(), "default");
  await p.save();
  assert.equal(p.saved[1].targets[0].level, "default");
});

test("a target a line command stored before the first Save is shown and survives the second (data-loss guard, 5yry)", async () => {
  const p = await savingPanel([target("t1", "n1")]);
  p.store([target("t1", "n1"), target("cmd", "n9")]);
  await p.save();
  assert.equal(findAll(p.root, (el) => el.ariaLabel === "JQL").length, 2);
  await p.save();
  assert.deepEqual(p.saved[1].targets, [target("t1", "n1"), target("cmd", "n9")]);
});

test("a query a line command replaced before the first Save is shown and survives the second (data-loss guard, 5yry)", async () => {
  const replaced = { ...target("t1", "n1"), jql: "project = NEW" };
  const p = await savingPanel([target("t1", "n1")]);
  p.store([replaced]);
  await p.save();
  assert.equal(inputByLabel(p.root, "JQL").value, "project = NEW");
  await p.save();
  assert.deepEqual(p.saved[1].targets, [replaced]);
});

test("a row edited or removed while a Save runs keeps that change (data-loss guard, 5yry)", async () => {
  let g = gate();
  const p = await savingPanel([target("t1", "n1"), target("t2", "n2")], () => g.p);
  button(p.root, "Save").onclick();
  await flush();
  type(inputByLabel(p.root, "JQL"), "project = MINE");
  findAll(p.root, (el) => el.tag === "button" && el.textContent === "Remove")[1].onclick();
  g.open();
  await flush();
  assert.equal(inputByLabel(p.root, "JQL").value, "project = MINE");
  g = gate();
  g.open();
  await p.save();
  assert.deepEqual(p.saved[1].targets, [{ ...target("t1", "n1"), jql: "project = MINE" }]);
});

test("Add query makes the row makeTarget builds (kvl7.35)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  const { root } = await openPanel({ saveSettings: async (next) => (saved.push(next), true), openNote: () => "n5" });
  button(root, "Add query").onclick();
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  type(findAll(root, (el) => el.tag === "input" && el.ariaLabel === "JQL")[0], "project = X");
  button(root, "Save").onclick();
  await flush();
  assert.deepEqual(saved[0].targets[0], makeTarget({ id: saved[0].targets[0].id, jql: "project = X", note: "n5" }, 0));
});

// ---------------------------------------------------------------- fwsf: focus, names and contrast

/** @param {any} root @param {string} text */
const buttons = (root, text) => findAll(root, (el) => el.tag === "button" && el.textContent === text);
const focused = () => /** @type {any} */ (globalThis.document).activeElement;

test("each query row is a group named by its position, and Note and Form keep their text readable (fwsf)", async () => {
  const p = await mergePanel([target("t1", "n1"), target("t2", "n2")]);
  const groups = () => findAll(p.root, (el) => el.role === "group").map((el) => el.ariaLabel);
  assert.deepEqual(groups(), ["Query 1", "Query 2"]);
  assert.deepEqual(findAll(p.root, (el) => el.tag === "span" && el.ariaLabel !== undefined), []);
  buttons(p.root, "Remove")[0].onclick();
  assert.deepEqual(groups(), ["Query 1"]);
});

test("Use the open note changes its row and keeps the button, so the focus stays (fwsf)", async () => {
  const { root } = await openPanel({ openNote: () => "n7" });
  button(root, "Add query").onclick();
  const use = button(root, "Use the open note");
  use.onclick();
  assert.deepEqual(shown(root, "Note"), ["Note n7"]);
  assert.equal(button(root, "Use the open note"), use);
});

test("Remove moves the focus to the next row's Remove, or to Add query (fwsf)", async () => {
  const p = await mergePanel([target("t1", "n1"), target("t2", "n2"), target("t3", "n3")]);
  buttons(p.root, "Remove")[1].onclick();
  assert.equal(focused(), buttons(p.root, "Remove")[1]);
  buttons(p.root, "Remove")[1].onclick(); // the last row
  assert.equal(focused(), button(p.root, "Add query"));
});

test("Clear token moves the focus to the token field, since it hides itself (fwsf)", async () => {
  writeAuth(STORED_A);
  const { root } = await openPanel();
  button(root, "Clear token").onclick();
  assert.equal(focused(), inputByLabel(root, "API token"));
});

test("Test connection and Save stay focusable while they run: aria-disabled, not disabled (fwsf)", async () => {
  for (const label of ["Test connection", "Save"]) {
    writeAuth(STORED_A);
    const g = gate();
    const { root } = await openPanel({ saveSettings: async () => (await g.p, true), buildJira: async () => ({ cloudId: "cloud-A", me: async () => (await g.p, {}) }) });
    const btn = button(root, label);
    btn.onclick();
    await flush();
    assert.equal(btn.ariaDisabled, "true", label);
    assert.ok(!btn.disabled, `${label} lost the focus by disabled`);
    g.open();
    await flush();
    assert.equal(btn.ariaDisabled, null, label);
  }
});

test("no theme colour is fixed in the panel styles (fwsf)", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/settings.js", import.meta.url), "utf8"), /#[0-9a-f]{3,8}\b/i);
});

// ---------------------------------------------------------------- gexs: the first setup names the next step

const NOT_HOST = "The site is not a host name. Enter it like example.atlassian.net.";
const NO_CLOUD = "Saved. Warning: No cloud ID is stored, so tickets may not sync: select Test connection.";

/** Opens the panel, types the site and a token, clicks `label` and returns what it left. @param {string} label @param {string} site @param {Parameters<typeof openPanel>[0]} [opts] */
async function clickWith(label, site, opts) {
  clearAuth();
  const p = await openPanel(opts);
  type(inputByLabel(p.root, "Site"), site);
  type(inputByLabel(p.root, "API token"), "tok-1");
  button(p.root, label).onclick();
  await flush();
  return p;
}

test("a filled site that is no host name is named as such, and writes no auth and no config (gexs)", async () => {
  for (const label of ["Test connection", "Save"]) {
    for (const site of ["example", "https://", "ex ample.atlassian.net"]) {
      let touched = 0;
      const p = await clickWith(label, site, { saveSettings: async () => (touched++, true), buildJira: async () => (touched++, { cloudId: "cloud-1", me: async () => ({}) }) });
      assert.deepEqual(p.statuses, [NOT_HOST], `${label} ${site}`);
      assert.equal(readAuth(), null, `${label} ${site}`);
      assert.equal(touched, 0, `${label} ${site}`);
    }
  }
});

test("an empty site keeps its own text (gexs)", async () => {
  assert.deepEqual((await clickWith("Save", "  ")).statuses, ["Enter the site first."]);
  assert.deepEqual((await clickWith("Test connection", "")).statuses, ["Enter the site and a token first."]);
});

test("a failed cloud ID lookup says where the cloud ID is (gexs)", async () => {
  const p = await clickWith("Test connection", "https://example.atlassian.net/jira", { buildJira: async () => { throw new JiraError("cloud-id", "no"); } });
  assert.deepEqual(p.statuses, ["Thymer could not look up the cloud ID. Open https://example.atlassian.net/_edge/tenant_info in a browser, copy the cloudId value into Cloud ID, then select Test connection again."]);
});

test("a passed test asks for Save only while another site is saved, read at the time of the test (gexs)", async () => {
  let saved = "";
  const p = await clickWith("Test connection", SITE_B, { savedSite: () => saved });
  assert.equal(p.statuses.at(-1), `Connected as Dee. Links will open https://${SITE_B}. Select Save to finish.`);
  saved = `https://${SITE_B}/`;
  button(p.root, "Test connection").onclick();
  await flush();
  assert.equal(p.statuses.at(-1), "Connected as Dee.");
});

test("Save warns when no cloud ID is stored after it (gexs)", async () => {
  const bare = await clickWith("Save", SITE_B);
  assert.equal(bare.statuses.at(-1), NO_CLOUD);
  assert.deepEqual(bare.oks, []);
  // A round that stores the looked-up ID while the save runs leaves nothing to warn about.
  const filled = await clickWith("Save", SITE_B, { saveSettings: async () => (writeAuth({ site: SITE_B, token: "tok-1", cloudId: "cloud-1" }), true) });
  assert.equal(filled.statuses.at(-1), "Settings saved.");
});

// ---------------------------------------------------------------- thymer-jira-5cmi: the panel says the truth after Clear token, and names the note

test("Clear token while Save waits: Saved says the token was cleared, with no cloud ID warning (thymer-jira-5cmi)", async () => {
  writeAuth(STORED_A);
  /** @type {any} */ let p;
  p = await openPanel({ saveSettings: async () => (button(p.root, "Clear token").onclick(), true) });
  type(inputByLabel(p.root, "API token"), "tok-1");
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(readAuth(), null);
  assert.equal(p.statuses.at(-1), "Saved. The token was cleared on this device; enter a new one and select Test connection.");
  assert.equal(p.tones.at(-1), "problem");
});

test("Clear token while Save waits keeps the other warnings after the cleared line (thymer-jira-5cmi)", async () => {
  writeAuth(STORED_A);
  /** @type {any} */ let p;
  p = await openPanel({ cfg: { site: SITE_A, template: "%key% %nosuch%", level: "minimal", targets: [] }, saveSettings: async () => (button(p.root, "Clear token").onclick(), true) });
  type(inputByLabel(p.root, "API token"), "tok-1");
  button(p.root, "Save").onclick();
  await flush();
  assert.match(p.statuses.at(-1) ?? "", /^Saved\. The token was cleared on this device; enter a new one and select Test connection\. Warning: .*known token/);
  assert.doesNotMatch(p.statuses.at(-1) ?? "", /No cloud ID/);
});

test("Use the open note names the note and asks for Save, with a keep tone (thymer-jira-5cmi)", async () => {
  const { root, statuses, tones } = await openPanel({ openNote: () => "n7", noteName: (g) => (g === "n7" ? "Sprint 7" : "") });
  button(root, "Add query").onclick();
  button(root, "Use the open note").onclick();
  assert.equal(statuses.at(-1), "The query will use the note Sprint 7. Select Save to finish.");
  assert.equal(tones.at(-1), "keep");
});

test("Use the open note for a note without a name says the open note, with a keep tone (thymer-jira-5cmi)", async () => {
  const { root, statuses, tones } = await openPanel({ openNote: () => "n7", noteName: () => "" });
  button(root, "Add query").onclick();
  button(root, "Use the open note").onclick();
  assert.equal(statuses.at(-1), "The query will use the open note. Select Save to finish.");
  assert.equal(tones.at(-1), "keep");
});

// ---------------------------------------------------------------- fvds: Save never reverts what another panel saved

const CHANGED = "The settings were changed in another panel or on another device. Reopen Settings, then make your change again.";

test("Save refuses when the site, template, level or fields were changed elsewhere, and writes neither auth nor config (data-loss guard, fvds)", async () => {
  const other = { template: "%key% new", site: SITE_B, level: "complete", fields: { minimal: [], extended: [{ id: "labels", name: "Labels" }], complete: [] } };
  for (const [key, value] of Object.entries(other)) {
    clearAuth();
    writeAuth(STORED_A);
    /** @type {any[]} */ const saved = [];
    const live = /** @type {any} */ ({ site: SITE_A, template: "%key%", level: "minimal", targets: [] });
    const p = await openPanel({ cfg: live, saveSettings: async (next) => (saved.push(next), true) });
    live[key] = value;
    type(inputByLabel(p.root, "API token"), "tok-1");
    button(p.root, "Save").onclick();
    await flush();
    assert.deepEqual(saved, [], key);
    assert.deepEqual(readAuth(), STORED_A, key);
    assert.equal(p.statuses.at(-1), CHANGED, key);
  }
});

test("two own Saves in a row pass although the stored config normalizes the values, and a query stored meanwhile still merges (fvds)", async () => {
  clearAuth();
  writeAuth(STORED_A);
  /** @type {any[]} */ const saved = [];
  const live = /** @type {any} */ ({ site: SITE_A, template: "%key%", level: "minimal", targets: [] });
  const p = await openPanel({ cfg: live, saveSettings: async (next) => (saved.push(next), Object.assign(live, next, { template: next.template || "%key% %summary%" }), true) });
  type(inputByLabel(p.root, "Template"), "");
  button(p.root, "Save").onclick();
  await flush();
  live.targets = [target("cmd", "n9")]; // a line command
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1].targets.map((/** @type {any} */ t) => t.id), ["cmd"]);
});

// ---------------------------------------------------------------- flpq: the preview before the first sync

/** The template preview line of a panel: the paragraph with its 76px left margin. @param {any} root */
const previewLine = (root) => findAll(root, (el) => el.tag === "p" && String(el.style).includes("76px"))[0].textContent;

test("with no synced ticket the preview shows the sample issue and follows the typed template (flpq)", async () => {
  const { root } = await openPanel({ cfg: { site: SITE_A, template: "%key% %summary%", level: "minimal", targets: [] } });
  assert.equal(previewLine(root), "Example: DEMO-123 Fix the login bug");
  type(inputByLabel(root, "Template"), "[%key%] %status% / %assignee%");
  assert.equal(previewLine(root), "Example: [DEMO-123] In Progress / Dee");
});

test("each known template token renders a non-empty sample value in the preview (flpq)", async () => {
  const { root } = await openPanel();
  for (const token of ["key", "summary", "status", "statuscategory", "assignee", "priority", "issuetype", "reporter", "resolution", "fixversion"]) {
    type(inputByLabel(root, "Template"), `%${token}%`);
    const shown = previewLine(root);
    assert.ok(shown.startsWith("Example: ") && shown.length > "Example: ".length && !shown.includes("%"), `${token} shows ${JSON.stringify(shown)}`);
  }
});

// ---------------------------------------------------------------- sutq: a field name with a comma

test("a level that holds a field named with a comma opens with its id and takes one more field, keeping the name (sutq)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "sutq-token", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  const site = [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }, { id: "labels", name: "Labels" }, { id: "customfield_20001", name: "Impact, customer" }];
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }], extended: [{ id: "customfield_20001", name: "Impact, customer" }], complete: [] };
  const p = await openPanel({
    cfg: { site: SITE_A, template: "%key% %summary%", level: "minimal", targets: [], fields },
    buildJira: async () => ({ cloudId: "cloud-1", me: async () => ({}), fields: async () => site }),
    saveSettings: async (next) => (saved.push(next), true),
  });
  assert.equal(inputByLabel(p.root, "Fields extended").value, "customfield_20001", "the level shows the id of the comma name");
  type(inputByLabel(p.root, "Fields extended"), "customfield_20001, Labels");
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(saved.length, 1, p.statuses.at(-1));
  assert.deepEqual(saved[0].fields.extended, [{ id: "customfield_20001", name: "Impact, customer" }, { id: "labels", name: "Labels" }]);
});
