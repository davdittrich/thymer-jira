// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../probes/cuj-probe.js", import.meta.url), "utf8");

/** Loads the probe over a fake Plugin and runs its wrapped onLoad once. @param {any[]} customs @param {boolean} [unloaded] */
async function load(customs, unloaded = false) {
  let loads = 0;
  class Plugin {
    onLoad() { loads++; }
  }
  /** @type {any} */ const window = {};
  new Function("plugins", "window", SRC)({ Plugin }, window);
  const self = /** @type {any} */ (new Plugin());
  self.unloaded = unloaded;
  self.data = { getAllCollections: async () => customs.map((custom) => ({ getConfiguration: () => ({ custom }) })) };
  await self.onLoad();
  return { loads, count: await window.__cujPreexisting };
}

test("the CUJ wrapper never loads the plugin over foreign Jira data (jhk.88)", async () => {
  assert.deepEqual(await load([{}]), { loads: 1, count: 0 });
  assert.deepEqual(await load([{ jira_cuj_data: true }]), { loads: 0, count: 1 });
  assert.deepEqual(await load([{}], true), { loads: 0, count: 0 }); // unloaded while the count ran
});

test("cleanup trashes only what setup() created, never a collection by name (by7.22)", async () => {
  /** @type {string[]} */ const trashed = [];
  const collection = (/** @type {string} */ guid, /** @type {string} */ name) => ({
    getGuid: () => guid,
    getName: () => name,
    getConfiguration: () => ({ name, custom: {} }),
    saveConfiguration: async (/** @type {any} */ conf) => { name = conf.name; },
    createRecord: () => "rec",
    trashPlugin: () => { trashed.push(guid); },
  });
  const cols = [collection("user00", "Jira CUJ scratch notes")];
  /** @type {any} */ const window = {};
  new Function("plugins", "window", "setTimeout", SRC)({ Plugin: class {} }, window, (/** @type {() => void} */ done) => done());
  window.__cujSelf = { data: { getAllCollections: async () => cols, createCollection: async () => { const c = collection("made00", "New"); cols.push(c); return c; } } };
  await window.__cuj.setup();
  await window.__cuj.cleanup();
  assert.deepEqual(trashed, ["made00"]);
});

test("the CUJ wrapper also refuses a workspace that holds ticket records (kvl7.5)", async () => {
  assert.deepEqual(await load([{ jira_cuj_tickets: true }]), { loads: 0, count: 1 });
});

/** A hidden collection of the given custom marker holding the given records. @param {Record<string, boolean>} custom @param {any[]} records */
const markedCollection = (custom, records) => ({ getConfiguration: () => ({ custom }), getAllRecords: async () => records, getGuid: () => "col", getName: () => "c" });

/** A record with a Jira id property and lines of one text segment each. @param {string} id @param {string[]} texts */
const ticket = (id, texts) => ({
  guid: `rec-${id}`,
  getName: () => id,
  prop: (/** @type {string} */ label) => ({ text: () => (label === "Jira id" ? id : label === "Jira hash" ? "h1 d1 c1" : null) }),
  getLineItems: async () => texts.map((text) => ({ segments: [{ type: "text", text }] })),
});

test("ticketRecord reads the ticket record of a key from the hidden tickets collection on any site (kvl7.5)", async () => {
  /** @type {any} */ const window = {};
  new Function("plugins", "window", SRC)({ Plugin: class {} }, window);
  window.__cujSelf = { data: { getAllCollections: async () => [
    markedCollection({ jira_comments: true }, [ticket("x.test/A-1", ["not a ticket collection"])]),
    markedCollection({ jira_cuj_tickets: true }, [ticket("x.test/B-2", ["other"]), ticket("x.test/A-1", ["— Jira comments (updated by the plugin) —", "Ada — 2026-01-01", ""])]),
  ] } };
  assert.deepEqual(await window.__cuj.ticketRecord("A-1"), { guid: "rec-x.test/A-1", hash: "h1 d1 c1", texts: ["— Jira comments (updated by the plugin) —", "Ada — 2026-01-01"] });
  assert.equal(await window.__cuj.ticketRecord("C-3"), null);
});

test("clearTicketHash empties the stored hash of one ticket record in the hidden tickets collection", async () => {
  /** @type {any} */ const window = {};
  new Function("plugins", "window", SRC)({ Plugin: class {} }, window);
  /** @type {Record<string, string>} */ const hashes = { "x.test/A-1": "h1", "x.test/B-2": "h2" };
  const rec = (/** @type {string} */ id) => ({ prop: (/** @type {string} */ label) => ({ text: () => (label === "Jira id" ? id : hashes[id]), set: (/** @type {string} */ v) => { hashes[id] = v; } }) });
  window.__cujSelf = { data: { getAllCollections: async () => [
    markedCollection({ jira_comments: true }, [rec("x.test/A-1")]),
    markedCollection({ jira_cuj_tickets: true }, [rec("x.test/B-2"), rec("x.test/A-1")]),
  ] } };
  assert.equal(await window.__cuj.clearTicketHash("A-1"), true);
  assert.deepEqual(hashes, { "x.test/A-1": "", "x.test/B-2": "h2" });
  assert.equal(await window.__cuj.clearTicketHash("C-3"), null);
});

test("cleanup trashes a hidden tickets collection by its marker (kvl7.5)", async () => {
  /** @type {string[]} */ const trashed = [];
  /** @type {any} */ const window = {};
  new Function("plugins", "window", "setTimeout", SRC)({ Plugin: class {} }, window, (/** @type {() => void} */ done) => done());
  const col = (/** @type {string} */ guid, /** @type {Record<string, boolean>} */ custom) => ({ ...markedCollection(custom, []), getGuid: () => guid, trashPlugin: () => { trashed.push(guid); } });
  window.__cujSelf = { ui: {}, data: { getAllCollections: async () => [col("tickets", { jira_cuj_tickets: true }), col("user", {})] } };
  await window.__cuj.cleanup();
  assert.deepEqual(trashed, ["tickets"]);
});

test("the real plugin's jira_data and jira_tickets collections are neither counted nor trashed", async () => {
  assert.deepEqual(await load([{ jira_data: true }, { jira_tickets: true }]), { loads: 1, count: 0 });
  /** @type {string[]} */ const trashed = [];
  const real = (/** @type {string} */ guid, /** @type {Record<string, boolean>} */ custom) => ({ getGuid: () => guid, getName: () => guid, getConfiguration: () => ({ custom }), trashPlugin: () => { trashed.push(guid); } });
  /** @type {any} */ const window = {};
  new Function("plugins", "window", "setTimeout", SRC)({ Plugin: class {} }, window, (/** @type {() => void} */ done) => done());
  window.__cujSelf = { ui: {}, data: { getAllCollections: async () => [real("real-data", { jira_data: true }), real("real-tix", { jira_tickets: true }), real("cuj-data", { jira_cuj_data: true }), real("cuj-tix", { jira_cuj_tickets: true })] } };
  await window.__cuj.cleanup();
  assert.deepEqual(trashed, ["cuj-data", "cuj-tix"]);
});

test("cleanup unloads the hosted plugin before it trashes, so no live store makes a new data collection", async () => {
  /** @type {string[]} */ const events = [];
  const col = { getGuid: () => "data00", getName: () => "Jira data", getConfiguration: () => ({ custom: { jira_cuj_data: true } }), trashPlugin: () => { events.push("trash"); } };
  /** @type {any} */ const window = {};
  new Function("plugins", "window", "setTimeout", SRC)({ Plugin: class {} }, window, (/** @type {() => void} */ done) => done());
  window.__cujSelf = { data: { getAllCollections: async () => [col] }, onUnload: () => { events.push("unload"); } };
  await window.__cuj.cleanup();
  assert.deepEqual(events, ["unload", "trash"]);
});
