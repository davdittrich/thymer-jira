// @ts-check
// The P0.7 fixture writer must keep real project keys out of file names and bodies (public repository).

import { test } from "node:test";
import assert from "node:assert/strict";
import { keyRedactor } from "../probes/fixture-keys.mjs";
import { scrub } from "../probes/scrub.mjs";

test("real project keys never reach the fixture name or body", () => {
	const redact = keyRedactor();
	const a = redact({ key: "ACME-12", fields: { project: { key: "ACME" }, parent: { key: "ACME-3" }, issuelinks: [{ inwardIssue: { key: "ZETA-9" } }] } });
	const b = redact({ key: "ZETA-9", fields: { project: { key: "ZETA" } } });
	const out = JSON.stringify([scrub(a), scrub(b)]);
	assert.doesNotMatch(out + a.key + b.key, /ACME|ZETA/);
	assert.match(a.key, /^[A-Z]+-12$/);
	assert.equal(a.fields.project.key, a.key.replace("-12", ""));
	assert.equal(b.key, a.fields.issuelinks[0].inwardIssue.key, "one real key maps to one placeholder across issues");
	assert.notEqual(a.fields.project.key, b.fields.project.key);
});

test("placeholders do not derive from the real key", () => {
	assert.equal(keyRedactor()({ key: "QQQ-1" }).key, keyRedactor()({ key: "WWW-1" }).key.replace(/-1$/, "") + "-1");
});
