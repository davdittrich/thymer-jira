// @ts-check
// The committed bundle holds the shared line-command module once. A second copy in one plugin would
// give that plugin two handlers on the one registry, so each Enter would run twice.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const KEY = 'Symbol.for("thymer.lineCommands")';
/** @param {string} text */
const count = (text) => text.split(KEY).length - 1;

test("dist/plugin.js holds the registry key as often as one copy of the package does", () => {
  const bundle = readFileSync(new URL("../dist/plugin.js", import.meta.url), "utf8");
  const pkg = readFileSync(fileURLToPath(import.meta.resolve("thymer-line-commands")), "utf8");
  assert.ok(count(pkg) > 0, "the package names the registry key");
  assert.equal(count(bundle), count(pkg), "one copy of the module is bundled, not none and not two");
});
