// @ts-check
// Unit tests for the settings screen. Two layers live here: the pure decisions (cloudIdToSave,
// thymer-jira-2zh / audit finding 2 / thymer-jira-bzp) and the real DOM-bound handlers, driven
// through stub document/localStorage globals — Save's auth-before-config order and its restore
// (thymer-jira-840), the identity rule (thymer-jira-map) and the shared-note refusal
// (thymer-jira-kvl7.6) only exist inside those handlers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cloudIdToSave, openSettings, resolveFieldEntries } from "../src/settings.js";
import { clearAuth, identityChanged, readAuth, writeAuth } from "../src/device.js";
import { makeTarget } from "../src/issue.js";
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

/**
 * Opens the real settings screen against stub owners; returns the tree and its recorders.
 * @param {{ cfg?: any, storedTargets?: () => any[], saveSettings?: (next: any) => Promise<boolean>, buildJira?: any, openNote?: () => string | null, noteName?: (guid: string) => string }} [opts]
 */
async function openPanel(opts = {}) {
  /** @type {string[]} */ const statuses = [];
  /** The messages marked as no problem, for the status bar icon. @type {string[]} */ const oks = [];
  const session = { issueCache: new Map([["AB-1", { key: "AB-1", fields: { summary: "s" } }]]), notFound: (() => { const n = expiring(NOT_FOUND_TTL_MS); n.set("UTF-8", true); return n; })(), lastIssue: null, timeZone: /** @type {any} */ ("UTC"), authHalt: false, localCooldownUntil: 0, running: false };
  const owner = {
    cfg: () => opts.cfg ?? { site: SITE_A, template: "%key% %summary%", level: "minimal", targets: [] },
    buildJira: opts.buildJira ?? (async () => ({ cloudId: "cloud-1", me: async () => ({ displayName: "Dee" }) })),
    saveSettings: opts.saveSettings ?? (async () => true),
    storedTargets: opts.storedTargets ?? (() => opts.cfg?.targets ?? []),
    openNote: opts.openNote ?? (() => null),
    noteName: opts.noteName ?? ((/** @type {string} */ g) => `Note ${g}`),
    describe: (/** @type {any} */ e) => `Jira: ${String(e?.message ?? e)}`,
    setStatus: (/** @type {string} */ t, /** @type {string | undefined} */ tone) => { statuses.push(t); if (tone === "ok") oks.push(t); },
  };
  const root = new FakeEl("div");
  await openSettings(owner, /** @type {any} */ ({ getElement: () => root, setTitle: () => {} }), /** @type {any} */ (session));
  return { root, session, statuses, oks };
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
  assert.equal(a.session.timeZone, "UTC"); // caches survive an unchanged identity
  assert.equal(a.session.issueCache.size, 1);
  assert.equal(a.session.notFound.size, 1);

  const b = await openPanel();
  type(inputByLabel(b.root, "API token"), "t2");
  button(b.root, "Test connection").onclick();
  await flush();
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
  button(root, "Add target").onclick();
  button(root, "Add target").onclick();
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
  assert.match(statuses.at(-1) ?? "", /Two sync targets share one note/);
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
  button(root, "Add target").onclick();
  type(findAll(root, (el) => el.tag === "input" && el.ariaLabel === "JQL")[0], "project = A"); // a JQL and no note
  button(root, "Save").onclick();
  await flush();
  assert.equal(saves, 0);
  assert.match(statuses.at(-1) ?? "", /missing its JQL query or its note/);
});

test("Use the open note writes the guid owner.openNote() returned, shows its name, and says so when none is open (kvl7.6)", async () => {
  /** @type {string | null} */ let open = null;
  const { root, statuses } = await openPanel({ openNote: () => open, noteName: (g) => (g === "n7" ? "Sprint 7" : "") });
  button(root, "Add target").onclick();
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  assert.match(statuses.at(-1) ?? "", /no open note/i); // nothing is open: note stays unchanged
  assert.equal(findAll(root, (el) => el.ariaLabel === "Result note")[0].textContent, "No note chosen");
  open = "n7";
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  assert.equal(findAll(root, (el) => el.ariaLabel === "Result note")[0].textContent, "Sprint 7");
});

test("a target's level select offers default first and a new target starts on default (kvl7.6)", async () => {
  const { root } = await openPanel();
  button(root, "Add target").onclick();
  const sel = findAll(root, (el) => el.tag === "select" && el.ariaLabel === "Target level")[0];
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

/** @param {string} id @param {string} note */
const target = (id, note) => ({ id, jql: `project = ${id}`, level: "default", note });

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

test("Save keeps a target a line command stored while the panel was open (F24-2, kvl7.24)", async () => {
  /** @type {any[]} */ let stored = [target("t1", "n1")];
  const p = await mergePanel(stored, () => stored);
  assert.equal(p.reads(), 0, "nothing is read at open");
  stored = [target("t1", "n1"), target("cmd", "n9")]; // the command saves while the panel is open
  button(p.root, "Save").onclick();
  await flush();
  assert.equal(p.reads(), 1, "the stored targets are read at Save");
  assert.deepEqual(p.saved[0].targets.map((/** @type {any} */ t) => t.id), ["t1", "cmd"]);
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
  const p = await mergePanel(stored, () => [...stored, target("cmd", "n9")]);
  button(p.root, "Remove").onclick(); // the first row, t1
  button(p.root, "Save").onclick();
  await flush();
  assert.deepEqual(p.saved[0].targets.map((/** @type {any} */ t) => t.id), ["t2", "cmd"]);
});

test("Add target makes the row makeTarget builds (kvl7.35)", async () => {
  clearAuth();
  writeAuth({ site: SITE_A, token: "tok", cloudId: "cloud-1" });
  /** @type {any[]} */ const saved = [];
  const { root } = await openPanel({ saveSettings: async (next) => (saved.push(next), true), openNote: () => "n5" });
  button(root, "Add target").onclick();
  findAll(root, (el) => el.tag === "button" && el.textContent === "Use the open note")[0].onclick();
  type(findAll(root, (el) => el.tag === "input" && el.ariaLabel === "JQL")[0], "project = X");
  button(root, "Save").onclick();
  await flush();
  assert.deepEqual(saved[0].targets[0], makeTarget({ id: saved[0].targets[0].id, jql: "project = X", note: "n5" }, 0));
});
