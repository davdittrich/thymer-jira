// @ts-check
// Unit tests for probes/scrub.mjs, the fail-closed allow-list scrubber that keeps P0.7
// fixture recordings safe to commit (thymer-jira-jhk.1/.2/.5/.12). node --test.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { scrub } from "../probes/scrub.mjs";

test("scrub masks mention nodes but keeps the node type", () => {
  const node = { type: "mention", attrs: { id: "712020:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", text: "@Some Person", accessLevel: "", localId: "247d8b4c-f252-4a72-bfce-b4582cb5248e" } };
  const out = /** @type {any} */ (scrub(node));
  assert.equal(out.type, "mention");
  assert.ok(!out.attrs.id.includes("712020:"), out.attrs.id);
  assert.match(out.attrs.id, /^0{6}:/, "the account-ID prefix is digit-masked, punctuation kept");
  assert.match(out.attrs.text, /^@x+ x+$/, "the mention name is letter-masked, @ and space kept");
  assert.equal(out.attrs.text.length, node.attrs.text.length);
  assert.ok(!JSON.stringify(out).includes("aaaaaaaa"), "the UUID survives nowhere");
});

test("scrub masks an email, an IP and free prose while keeping shape", () => {
  const out = /** @type {any} */ (scrub({ emailAddress: "ada.lovelace@example.com", host: "192.168.1.5", text: "Rotate the tracking password now!" }));
  assert.match(out.emailAddress, /^x+\.x+@x+\.x+$/);
  assert.equal(out.host, "000.000.0.0");
  assert.equal(out.text, "xxxxxx xxx xxxxxxxx xxxxxxxx xxx!");
});

test("scrub keeps strings only under allow-listed keys", () => {
  const out = /** @type {any} */ (scrub({
    key: "DEMOPL-4733",
    updated: "2026-12-15T18:30:00.000+0000",
    fields: { summary: "Revoke the token", status: { state: "DONE" }, resolutiondate: null, assignee: { displayName: "Ada Lovelace" } },
  }));
  assert.equal(out.key, "DEMOPL-4733");
  assert.equal(out.updated, "2026-12-15T18:30:00.000+0000");
  assert.ok(!out.fields.summary.includes("Revoke"), out.fields.summary);
  assert.equal(out.fields.status.state, "DONE");
  assert.equal(out.fields.resolutiondate, null);
  assert.ok(!out.fields.assignee.displayName.includes("Ada"), out.fields.assignee.displayName);
});

// The policy, restated on purpose: an oracle that imported the scrubber's lists would accept whatever they say.
const STRING_KEYS = new Set(["type", "version", "key", "level", "language", "colorName", "state", "layout", "created", "updated", "resolutiondate", "duedate", "timeZone"]);
const NUMBER_KEYS = new Set(["version", "level", "order", "startAt", "maxResults", "total", "hierarchyLevel"]);

/** Fails on any string or number the policy does not allow. @param {any} value @param {string} key @param {string} where */
function unscrubbed(value, key, where) {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) unscrubbed(v, Array.isArray(value) ? "" : k, `${where}.${k}`);
  } else if (typeof value === "string" && !STRING_KEYS.has(key)) {
    assert.doesNotMatch(value.replace(/[x0]/g, ""), /[\p{L}\p{N}]/u, `${where}: unmasked string`);
  } else if (typeof value === "number" && !NUMBER_KEYS.has(key)) {
    assert.equal(value, 0, `${where}: unmasked number`);
  }
}

test("scrub zeroes every number outside the allow-listed keys (by7.28)", () => {
  assert.deepEqual(scrub({ accountId: 123456789, phone: [4915112345678], attrs: { id: 55, level: 2 }, total: 7, ok: true, none: null }), { accountId: 0, phone: [0], attrs: { id: 0, level: 2 }, total: 7, ok: true, none: null });
});

test("every committed fixture is fully scrubbed (jhk.1/.2/.12)", () => {
  const dir = new URL("./fixtures/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  assert.ok(files.length > 0, "fixtures exist");
  for (const name of files) {
    const raw = readFileSync(new URL(name, dir), "utf8");
    assert.ok(!raw.includes("712020:"), `${name}: an Atlassian account ID survives`);
    unscrubbed(JSON.parse(raw), "", name);
  }
});