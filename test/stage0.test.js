// @ts-check
// Loads probes/stage0.js over a fake AppPlugin and drives single probes offline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../probes/stage0.js", import.meta.url), "utf8");

/** A probe instance whose pacing delays return at once. @returns {any} */
function load() {
  const Plugin = new Function("AppPlugin", "setTimeout", `${SRC}\nreturn Plugin;`)(class {}, (/** @type {() => void} */ done) => done());
  return new Plugin();
}

test("P0.8 never trashes a collection it did not create (by7.22)", async () => {
  let trashed = 0;
  const plugin = load();
  plugin.events = { on() {} };
  plugin.data = { getAllCollections: async () => [{ getName: () => "Stage 0 scratch", trashPlugin: () => { trashed++; } }], createCollection: async () => null };
  await plugin.p08({}, []);
  assert.equal(trashed, 0);
});

test("P0.5 passes only when all twenty calls answer 200 (by7.27)", async () => {
  for (const [status, expected] of [[401, false], [0, false], [200, true]]) {
    const plugin = load();
    plugin.call = async () => ({ status, headers: {} });
    /** @type {Array<{ pass: boolean }>} */ const checks = [];
    await plugin.p05({}, checks);
    assert.equal(checks.every((c) => c.pass), expected, `status ${status}`);
  }
});
