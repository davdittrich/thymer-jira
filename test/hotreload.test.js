// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Spawns a process, so it needs more than the suite's 500 ms per test.
// Port 1 refuses the connection, so nothing live is touched; the guids skip the desktop lookup.
test("hotreload.mjs accepts 'on' as its mode (jhk.75)", { timeout: 8_000 }, () => {
  const script = new URL("../probes/hotreload.mjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, [script, "on", "--port", "1", "--wsguid", "w", "--guid", "g"], { encoding: "utf8", timeout: 6_000 });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.signal, null);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--remote-debugging-port=1\b/);
});
