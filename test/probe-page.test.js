// @ts-check
// The CDP runners' shared rules (probes/page.mjs): which page may receive credentials.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HOST_GUID, WS_GUID, connect, harnessBundle, probeEnv, recordRow, requireThymerIds, restore, snapshot, thymerPage, tokenOf } from "../probes/page.mjs";

const HOST = "example.thymer.com";
const ORIGIN = `https://${HOST}`;
const WS = `${ORIGIN}/?from_accounts=yes`;
const page = (/** @type {string} */ url) => ({ type: "page", url });

test("only a page of the exact workspace origin is selected (by7.21)", () => {
  for (const url of ["https://evil.example/", "https://notthymer.com/", `https://evil.example/?${HOST}`, `http://${HOST}/`, `file:///${HOST}`, ""]) {
    assert.equal(thymerPage([page(url)], undefined, ORIGIN), undefined, url);
  }
  assert.equal(thymerPage([{ type: "worker", url: WS }], undefined, ORIGIN), undefined);
  assert.equal(thymerPage([page("https://evil.example/x")], "evil", ORIGIN), undefined, "--url-match only narrows");
  assert.equal(thymerPage([page(WS)], "nomatch", ORIGIN), undefined);
  assert.equal(thymerPage([page("https://evil.example/"), page(WS)], undefined, ORIGIN)?.url, WS);
  assert.equal(thymerPage([page(WS)], undefined, ""), undefined, "no configured origin selects nothing");
});

test("requireThymerIds() exits 2 naming each missing THYMER_ key, and returns the ids when set", () => {
  const exit = (/** @type {number} */ c) => { throw new Error(`exit ${c}`); };
  const lines = /** @type {string[]} */ ([]);
  const err = (/** @type {string} */ m) => lines.push(m);
  assert.throws(() => requireThymerIds({ THYMER_WS_GUID: "" }, exit, err), /exit 2/);
  for (const key of ["THYMER_ORIGIN", "THYMER_WS_GUID", "THYMER_HOST_GUID"]) assert.ok(lines.join("\n").includes(key), key);
  lines.length = 0;
  assert.throws(() => requireThymerIds({ THYMER_ORIGIN: ORIGIN, THYMER_WS_GUID: "W" }, exit, err), /exit 2/);
  assert.ok(lines.join("\n").includes("THYMER_HOST_GUID") && !lines.join("\n").includes("THYMER_WS_GUID"));
  assert.deepEqual(requireThymerIds({ THYMER_ORIGIN: ORIGIN, THYMER_WS_GUID: "W", THYMER_HOST_GUID: "H" }, exit, err), { origin: ORIGIN, wsGuid: "W", hostGuid: "H" });
});

test("each CDP runner refuses to start without the THYMER_ keys (exit 2, before any connection)", () => {
  // Empty values stand in for absent keys: loadEnvFile never overrides a set variable, so a real .env cannot leak in.
  const env = { PATH: process.env.PATH ?? "", HOME: tmpdir(), THYMER_ORIGIN: "", THYMER_WS_GUID: "", THYMER_HOST_GUID: "" };
  for (const runner of ["run-cuj.mjs", "run-stage0.mjs"]) {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL(`../probes/${runner}`, import.meta.url)), "--port", "1"], { encoding: "utf8", env, cwd: tmpdir() });
    assert.equal(run.status, 2, `${runner}: ${run.stderr}`);
    for (const key of ["THYMER_ORIGIN", "THYMER_WS_GUID", "THYMER_HOST_GUID"]) assert.ok(run.stderr.includes(key), `${runner} names ${key}`);
    assert.ok(!run.stderr.includes("no Thymer page"), `${runner} stops before connecting`);
  }
});

test("restore() returns localStorage to the state snapshot() found (by7.23)", async () => {
  for (const start of [{ "davdittrich.jira.auth": "old", "hotreload-enabled": "host", "hotreload-code": "mine", other: "1" }, {}]) {
    const map = new Map(Object.entries(start));
    const storage = { getItem: (/** @type {string} */ k) => map.get(k) ?? null, setItem: (/** @type {string} */ k, /** @type {string} */ v) => map.set(k, v), removeItem: (/** @type {string} */ k) => map.delete(k) };
    const ev = async (/** @type {string} */ expression) => new Function("localStorage", `return ${expression}`)(storage);
    const found = await snapshot(ev);
    for (const k of ["davdittrich.jira.auth", "hotreload-enabled", "hotreload-code", "hotreload-config", "hotreload-css"]) storage.setItem(k, "probe");
    await restore(ev, found);
    assert.deepEqual(Object.fromEntries(map), start);
  }
});

test("recordRow() keeps every row inside the CUJ table (thymer-jira-22s.20)", () => {
  const head = "## CUJ verification (task 7)\n\n| CUJ | Client |\n| --- | --- |\n";
  const tail = "\n## Re-verification\n\ntext\n";
  const doc = recordRow(`${head}| CUJ1 | web | old |\n${tail}`, "CUJ2", "web", "| CUJ2 | web | new |");
  assert.equal(doc, `${head}| CUJ1 | web | old |\n| CUJ2 | web | new |\n${tail}`);
  assert.equal(recordRow(doc, "CUJ1", "web", "| CUJ1 | web | again |"), doc.replace("| old |", "| again |"));
  const fresh = recordRow("# Probes\n", "CUJ1", "web", "| CUJ1 | web | new |");
  assert.match(fresh, /## CUJ verification \(task 7\)\n[\s\S]*\| --- \|\n\| CUJ1 \| web \| new \|\n$/);
});

test("recordRow() does not borrow a later section's table (thymer-jira-22s.20)", () => {
  const doc = "## CUJ verification (task 7)\n\nno table\n\n## Other\n\n| A |\n| --- |\n";
  assert.throws(() => recordRow(doc, "CUJ1", "web", "| CUJ1 | web | new |"), /has no table/);
});

test("probeEnv() loads the .env over stray variables and prefers ATLASSIAN_TOKEN (kvl7.48)", () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-env-"));
  const keys = ["JIRA_SITE", "JIRA_TOKEN", "ATLASSIAN_TOKEN", "JIRA_CLOUD_ID", "JIRA_TEST_KEY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.JIRA_SITE = "stray.example";
    writeFileSync(join(dir, ".env"), "JIRA_SITE=file.example\nJIRA_TOKEN=fake-jira\nATLASSIAN_TOKEN=fake-atlassian\n");
    const e = probeEnv(dir);
    assert.equal(e.token, "fake-atlassian");
    assert.equal(e.site, "file.example");
    assert.deepEqual(e.missing, []);
    assert.deepEqual(probeEnv(dir, "cloudId").missing, ["JIRA_CLOUD_ID"]);
    assert.deepEqual(probeEnv(dir, "testKey").missing, ["JIRA_TEST_KEY"]);
    writeFileSync(join(dir, ".env"), "JIRA_SITE=file.example\n");
    assert.deepEqual(probeEnv(dir).missing, ["a token (ATLASSIAN_TOKEN or JIRA_TOKEN)"]);
    writeFileSync(join(dir, ".env"), "JIRA_TOKEN=t\nJIRA_CLOUD_ID=c\nJIRA_TEST_KEY=K-1\n");
    const f = probeEnv(dir, "cloudId", "testKey");
    assert.deepEqual([f.missing, f.cloudId, f.testKey], [["JIRA_SITE"], "c", "K-1"]);
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tokenOf() reads ATLASSIAN_TOKEN first, then JIRA_TOKEN; the guid defaults are strings (kvl7.48)", () => {
  assert.equal(tokenOf({ ATLASSIAN_TOKEN: "a", JIRA_TOKEN: "j" }), "a");
  assert.equal(tokenOf({ JIRA_TOKEN: "j" }), "j");
  assert.equal(typeof WS_GUID, "string");
  assert.equal(typeof HOST_GUID, "string");
});

test("connect() prints the hint and exits 2 when CDP rejects (kvl7.46)", async (t) => {
  const exit = (/** @type {number} */ c) => { throw new Error(`exit ${c}`); };
  for (const [err, name] of /** @type {[Error, string][]} */ ([[new TypeError("x"), "TypeError"], [Object.assign(new Error("x"), { code: "ECONNREFUSED" }), "ECONNREFUSED"]])) {
    const lines = /** @type {string[]} */ ([]);
    t.mock.method(console, "error", (/** @type {string} */ m) => lines.push(m));
    await assert.rejects(connect(async () => { throw err; }, { port: 9222 }, exit), /exit 2/);
    t.mock.restoreAll();
    assert.match(lines.join("\n"), /--remote-debugging-port=9222/);
    assert.ok(lines.join("\n").includes(name), name);
  }
  const client = { ok: true };
  const got = await connect(async ({ target }) => { assert.equal(target([page("https://evil.example/")]), undefined); return client; }, { port: 1 }, exit);
  assert.equal(got, client);
});

test("harnessBundle swaps each real marker literal once and refuses any other count", () => {
  const src = 'const A = "jira_data"; const B = "jira_tickets"; // keep jira_data in comments';
  assert.equal(harnessBundle(src), 'const A = "jira_cuj_data"; const B = "jira_cuj_tickets"; // keep jira_data in comments');
  assert.throws(() => harnessBundle('const B = "jira_tickets";'), /jira_data/);
  assert.throws(() => harnessBundle('const A = "jira_data"; const B = "jira_tickets";\nx("jira_tickets");'), /jira_tickets/);
});
