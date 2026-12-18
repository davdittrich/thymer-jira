#!/usr/bin/env node
// CUJ 1-7 verification runner (task thymer-jira-1zk.7): drives the real dist/plugin.js and a
// scratch probe over CDP on one Thymer client, asserting each critical user journey against
// the live workspace and the live Jira gateway. Usage:
//   node probes/run-cuj.mjs --platform desktop [--port 9224] [--only CUJ2,CUJ3] [--record]
// Reads JIRA_SITE, JIRA_CLOUD_ID and a token (ATLASSIAN_TOKEN, else JIRA_TOKEN) from .env; never
// prints them. Cleanup trashes the scratch records, then restores the auth key and hot-reload
// keys the run found and reloads the page, on every path.

import CDP from "chrome-remote-interface";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOST_GUID, WS_GUID, connect, probeEnv, harnessBundle, recordRow, requireThymerIds, restore, revision, snapshot } from "./page.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values: args } = parseArgs({ options: { platform: { type: "string" }, port: { type: "string" }, only: { type: "string" }, record: { type: "boolean" }, wsguid: { type: "string" }, "host-guid": { type: "string" } } });
const platform = args.platform ?? "desktop";
const port = Number(args.port ?? (platform === "web" ? 9222 : 9224));
const only = args.only ? String(args.only).split(",") : null;
const record = Boolean(args.record);
requireThymerIds(); // before any work or connection
const rev = revision(); // read before the run: the code it tests
console.log(`testing ${rev}`);
// The hot-reload host: any installed plugin, replaced for the run and restored after it.
// shortcut: no SIGINT/SIGKILL handler, a killed run leaves token and override behind; add one if runs get interrupted.
const wsGuid = args.wsguid ?? WS_GUID;
const hostGuid = args["host-guid"] ?? HOST_GUID;

const e = probeEnv(ROOT, "testKey");
if (e.missing.length) { console.error(`.env needs ${e.missing.join(", ")}`); process.exit(2); }
const { site, token, testKey: KEY } = e; // KEY: one real issue the journeys paste and sync
const AUTH = { site: String(site).replace(/^https?:\/\//, "").replace(/\/.*$/, ""), token, cloudId: e.cloudId }; // settings.js stores the bare host; match that shape

const client = await connect(CDP, { port, platform });
const { Runtime } = client;

/** @param {string} expression @param {any} [opts] */
async function ev(expression, opts = {}) {
  const out = await Runtime.evaluate({ expression, returnByValue: true, timeout: 60_000, ...opts });
  if (out.exceptionDetails) throw new Error(`evaluate: ${JSON.stringify(out.exceptionDetails).slice(0, 200)}`);
  return out.result?.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls an expression until truthy. @param {string} expression @param {number} [timeoutMs] */
async function waitFor(expression, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await ev(expression, { awaitPromise: true }).catch(() => null);
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(500);
  }
}

// refreshPlugin wants the config as a JSON *string*, exactly like run-stage0.mjs passes it.
const pushCode = (code, conf) => ev(`window.refreshPlugin(${JSON.stringify(code)}, ${JSON.stringify(JSON.stringify(conf))})`, { awaitPromise: true });

// ---------------------------------------------------------------- page plumbing

// Foreign-data guard (jhk.4): the onLoad wrapper counts marked collections before openStore's
// scan; a count above 0 means the real plugin already stores data here and cleanup must not run.
let foreign = false;
let preChecked = false;
/** Patches window.fetch once per page load to count gateway calls (URLs only; the token travels in a header). */
async function installFetchCounter() {
  await ev(`(() => {
    if (window.__cujFetchPatched) return "already";
    const orig = window.fetch.bind(window);
    window.__cujFetches = [];
    window.fetch = function (url, init) {
      try {
        const u = String(url && url.href ? url.href : url);
        if (/atlassian\\.com|atlassian\\.net/.test(u)) window.__cujFetches.push(u.replace(/[?].*/, "?…"));
      } catch { /* never break the page */ }
      return orig(url, init);
    };
    window.__cujFetchPatched = true;
    return "patched";
  })()`);
}
const resetFetches = () => ev("window.__cujFetches = []");
const fetchCount = () => ev("(window.__cujFetches || []).length");

const PROBE_SRC = fs.readFileSync(path.join(ROOT, "probes", "cuj-probe.js"), "utf8");
const BUNDLE_SRC = harnessBundle(fs.readFileSync(path.join(ROOT, "dist", "plugin.js"), "utf8")) + "\n;" + PROBE_SRC + "\n//# sourceURL=thymer-jira-cuj.js";
const PLUGIN_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));

/**
 * Pushes the real bundle with its tools epilogue in ONE script: behaviour and observation then
 * share a single live instance (window.__cujSelf / window.__cuj). Replaces any earlier push.
 * The settle wait lets the previous instance's hidden-collection saves become visible to this
 * instance's openStore scan, so pushes reuse the marked collections instead of minting new
 * pairs (thymer-jira-k43 evidence: uns settled pushes multiplied them to 9.8k).
 */
async function pushBundle(custom) {
  const conf = { ...PLUGIN_JSON, custom: { site: AUTH.site, template: "%key% %summary% (%status%)", level: "minimal", targets: [], ...custom } };
  await ev(`window.__cujSelf = undefined;`, {});
  await pushCode(BUNDLE_SRC, conf);
  const self = await waitFor('typeof window.__cujSelf === "object" ? true : null', 10_000);
  if (self !== true) throw new Error("the instance-capture epilogue never ran");
  // First push of the run: check what the workspace held BEFORE this push (jhk.4). The count only
  // exists once the onLoad wrapper has run, so it must be awaited here, not read at start-up.
  if (!preChecked) {
    await waitFor("window.__cujPreexisting !== undefined", 10_000);
    const n = await ev("window.__cujPreexisting", { awaitPromise: true });
    if (n !== 0) { // fails closed: an unread count is not a clean workspace
      foreign = true;
      throw new Error(`this workspace already holds Jira plugin data, or it could not be counted (${n}); use a workspace without it`);
    }
    preChecked = true;
  }
  const status = await waitFor(getStatusExpr, 25_000);
  if (!status) throw new Error("the plugin's status-bar line never appeared");
  // The status bar shows before initStore finishes; counting or pushing earlier let the next
  // push's openStore scan race this instance's hidden-collection saves (thymer-jira-k43).
  const opened = await waitFor('typeof window.__cujSelf === "object" && window.__cujSelf.store ? true : null', 30_000);
  if (opened !== true) throw new Error("openStore never finished — this instance's store is still null");
  await sleep(2_500); // settle: hidden-collection writes must be visible before the next push scans
  return status;
}

/** The plugin's status-bar text, or null. */
const getStatusExpr = `(() => {
  for (const el of document.querySelectorAll("*")) {
    if (el.children.length) continue;
    const t = (el.textContent || "").trim();
    if (t.startsWith("Jira:")) return t;
  }
  return null;
})()`;

/** Calls a tool on the live instance (same push as the behaviour). */
const callProbe = (method, ...params) => ev(`window.__cuj.${method}(${params.map((p) => JSON.stringify(p)).join(", ")})`, { awaitPromise: true });

const setAuth = (auth) => ev(auth ? `localStorage.setItem('davdittrich.jira.auth', ${JSON.stringify(JSON.stringify(auth))})` : `localStorage.removeItem('davdittrich.jira.auth')`);

// ---------------------------------------------------------------- the journeys

/** @type {Record<string, { pass: boolean, checks: Array<{name: string, pass: boolean, detail: string}> }>} */
const results = {};

async function cuj(name, fn) {
  const checks = [];
  const check = (cname, pass, detail = "") => {
    checks.push({ name: cname, pass: Boolean(pass), detail: String(detail).slice(0, 300) });
    console.log(`  ${pass ? "ok " : "XX "} ${cname}${detail ? `: ${String(detail).slice(0, 160)}` : ""}`);
  };
  try {
    await fn(check);
  } catch (e) {
    if (foreign) throw e; // the workspace is not clean: abort the whole run instead of running journeys on it
    check("harness", false, e instanceof Error ? e.message : String(e));
  }
  const pass = checks.length > 0 && checks.every((c) => c.pass);
  results[name] = { pass, checks };
  console.log(`${pass ? "PASS" : "FAIL"} ${name}`);
}

const run = async () => {
  // The installed plugin would claim the !jira lines the journeys type, so the run needs it switched off here.
  if ((await ev('globalThis[Symbol.for("thymer.lineCommands")]?.commands.has("jira") === true')) === true) {
    throw new Error("the installed Jira plugin is running in this window and claims !jira lines: turn it off in the Plugins panel, reload, and run again");
  }
  await ev("window.__cujPreexisting = undefined"); // count fresh: only collections that exist before this run's first push are pre-existing (jhk.4)
  await installFetchCounter();

  if (!only || only.includes("CUJ1")) await cuj("CUJ1", async (check) => {
    await setAuth(null);
    // Count from BEFORE the push: a reset after it erases any request the load sent, so the
    // no-token check could never fail (jhk.17).
    await resetFetches();
    const s1 = await pushBundle({});
    check("no token shows needs-token", /needs token/.test(s1), s1);
    check("a device without a token sends nothing", (await fetchCount()) === 0, `${await fetchCount()} gateway calls`);
    await setAuth(AUTH);
    await resetFetches(); // keep the next check about this load only
    const s2 = await pushBundle({});
    check("stored token shows ready", /ready/.test(s2), s2);
    check("loading alone sends nothing", (await fetchCount()) === 0, `${await fetchCount()} gateway calls`);
    check("not run (manual or unit-proven): Test-connection UI and cloud-ID paste are manual rows per the design", true, "me()/401 verified by live-gate + P0.2 from this origin");
  });

  let scratch = null;
  let lineGuid = null;

  if (!only || only.includes("CUJ2")) await cuj("CUJ2", async (check) => {
    await setAuth(AUTH);
    await pushBundle({});
    const scratchNew = await callProbe("setup");
    scratch = scratch ?? scratchNew;
    await resetFetches();
    lineGuid = await callProbe("addLine", scratch.rec, `see ${KEY} for details`);
    check("the pasted key became a lineitem event the plugin saw", Boolean(lineGuid), `line ${lineGuid}`);
    const converted = await waitFor(`(() => {
      return window.__cuj.readLine(${JSON.stringify(lineGuid)}).then((l) => (l && l.segments.some((s) => s.type === "linkobj" && /browse\\/${KEY}/.test(String(s.text && s.text.link)))) ? l : null);
    })()`, 15_000);
    check("the line now holds a linkobj", Boolean(converted), converted ? "" : "no linkobj within 15 s");
    if (converted) {
      const seg = converted.segments.find((s) => s.type === "linkobj");
      check("its URL is the browse link and its title rendered", new RegExp(KEY).test(seg.text.title ?? "") && typeof seg.text.link === "string", JSON.stringify(seg.text).slice(0, 120));
      const texts = converted.segments.filter((s) => s.type === "text").map((s) => s.text).join("|");
      check("the rest of the line is unchanged", texts.includes("see") && texts.includes("for details"), texts);
    }
    /** @type {any} */ let st = null;
    for (let i = 0; i < 20 && !(st?.linkCount >= 1); i++) {
      await sleep(750);
      st = await callProbe("jiraState");
    }
    check("the link entered the hidden index with its title", Boolean(st && st.linkCount >= 1) && Object.values(st?.linkTitles ?? {}).some((t) => new RegExp(KEY).test(String(t))), `links: ${st?.linkCount}`);
    const gw = await ev("(window.__cujFetches || []).filter(u => u.includes('/search/jql')).length");
    check("exactly one gateway search for the pasted key", gw === 1, `${gw} searches`);
  });

  if (!only || only.includes("CUJ3")) await cuj("CUJ3", async (check) => {
    if (!scratch) throw new Error("run CUJ2 first");
    await pushBundle({ targets: [{ id: "cuj-t1", jql: `key = ${KEY}`, note: scratch.plain, level: "minimal" }] });
    await resetFetches();
    await callProbe("navigate", { itemGuid: lineGuid });
    const round = await waitFor(`(() => window.__cuj.jiraState().then((s) => (s.round ? s : null)))()`, 25_000);
    check("opening the page ran a round and stored jira.round", Boolean(round?.round), round ? `round set` : "no round within 25 s");
    // The watermark lands in step 5, after the writes — poll for it instead of reading the early snapshot.
    const wm = await waitFor(`(() => window.__cuj.jiraState().then((s) => (s.round && s.watermarks?.["cuj-t1"]?.wm ? s : null)))()`, 25_000);
    check("the target watermark was stored with its fingerprint", Boolean(wm?.watermarks?.["cuj-t1"]?.fp), JSON.stringify(wm?.watermarks ?? {}));
    const row = await callProbe("ticketRecord", KEY);
    check("one ticket record appeared in the hidden tickets collection with its stamp", Boolean(row?.hash), row ? "" : "no record");
    const afterFirst = await fetchCount();
    await callProbe("navigate", { itemGuid: lineGuid });
    await sleep(4000);
    check("a second page within 10 minutes costs nothing (G5-3)", (await fetchCount()) === afterFirst, `${afterFirst} -> ${await fetchCount()}`);
    check("not run (manual or unit-proven): a real Jira-side edit cannot be made by a read-only gate; the updated-filter and rewrite paths are unit-proven", true, "");
  });

  if (!only || only.includes("CUJ4")) await cuj("CUJ4", async (check) => {
    if (!scratch) throw new Error("run CUJ3 first");
    const before = await callProbe("jiraState");
    check("round 1 initialised jira.reconciled", Boolean(before.reconciled), `reconciled ${before.reconciled ?? "unset"}`);
    await callProbe("rewind", { roundAgoMs: 700_000, reconciledAgoMs: 90_000_000 }); // the daily reconcile is due
    await resetFetches();
    await callProbe("navigate", { itemGuid: lineGuid });
    const after = await waitFor(`(() => window.__cuj.jiraState().then((s) => (s.reconciled && s.reconciled > ${Math.floor(Date.now() / 1000)} * 1000 - 900_000 ? s : null)))()`, 25_000);
    check("the reconciled stamp advanced after the daily reconcile", Boolean(after && after.reconciled > (before.reconciled ?? 0)), `reconciled ${before.reconciled} -> ${after?.reconciled}`);
    check("the still-matching ticket record stayed", Boolean(await callProbe("ticketRecord", KEY)), "");
  });

  if (!only || only.includes("CUJ5")) await cuj("CUJ5", async (check) => {
    if (!scratch) throw new Error("run CUJ3 first");
    const rowExpr = `window.__cuj.ticketRecord(${JSON.stringify(KEY)}).then((r) => (r && r.hash ? r : null))`;
    const minimalHash = (await ev(rowExpr, { awaitPromise: true }))?.hash ?? ""; // the complete round must replace it
    await pushBundle({ targets: [{ id: "cuj-t1", jql: `key = ${KEY}`, note: scratch.plain, level: "complete" }] }); // the level change clears the watermark
    await callProbe("rewind", { roundAgoMs: 700_000 });
    await callProbe("navigate", { itemGuid: lineGuid });
    const note = await waitFor(`(() => window.__cuj.ticketRecord(${JSON.stringify(KEY)}).then((n) => (n && n.texts.some((t) => /Jira comments \\(updated by the plugin\\)/.test(t)) ? n : null)))()`, 25_000);
    let diag = "";
    if (!note) {
      // On failure, dump what the live instance actually sees: marked ticket collections and their records, plus the status bar (round errors surface there).
      diag = String(await ev(`(async () => { try { const cols = await window.__cujSelf.data.getAllCollections(); const seen = []; for (const c of cols) { if (c.getConfiguration()?.custom?.jira_cuj_tickets !== true) continue; const recs = await c.getAllRecords(); seen.push(c.getName() + "[" + c.getGuid().slice(0, 6) + "]:" + JSON.stringify(recs.map((r) => r.getName()))); } let status = null; for (const el of document.querySelectorAll("*")) { if (!el.children.length && (el.textContent || "").trim().startsWith("Jira:")) { status = el.textContent.trim(); break; } } return seen.join(" | ") + " || status: " + status; } catch (e) { return "diag failed: " + String((e && e.message) || e); } })()`, { awaitPromise: true }));
    }
    check("the ticket record has a comments part in the hidden tickets collection", Boolean(note), note ? `${note.texts.length} lines` : `no comments part within 25 s; ${diag}`);
    if (note) {
      check("the comments part opens with its marker line", note.texts.some((t) => /Jira comments \(updated by the plugin\)/.test(t)), String(note.texts[0]).slice(0, 80));
      // insertFromMarkdown consumes the "### " syntax, so headings come back as typed line items
      // whose segment text has no hashes — match the rendered text (newest-first order is unit-proven).
      const hasHeads = note.texts.some((t) => /.+ — \d{4}-\d{2}-\d{2}/.test(t)) || note.texts.includes("No comments.");
      check("the comments carry author headers", hasHeads, hasHeads ? "" : JSON.stringify(note.texts.slice(0, 3)).slice(0, 200));
    }
    // The user's note goes on the imported record: only that record is ever rewritten (by7.25).
    const row = await waitFor(`${rowExpr}.then((r) => (r && r.hash !== ${JSON.stringify(minimalHash)} ? r : null))`, 25_000); // the hash is written last
    check("the imported record finished its complete round", Boolean(row), row ? "" : `no new Jira hash on ${KEY} within 25 s`);
    if (!row) return;
    const userNote = await callProbe("addLine", row.guid, "my own note above the plugin area"); // inserts as first child, above the marker
    const seeded = await waitFor(`${rowExpr}.then((r) => (r && r.texts.length > ${row.texts.length} ? r : null))`, 10_000);
    check("the note sits on the imported record above a plugin area", (seeded?.texts.length ?? 0) > 1, `${row.texts.length} -> ${seeded?.texts.length} lines`);
    if (!seeded) return;
    // jhk.18: an unchanged issue's hash matches, plan() would skip and no rewrite runs
    check("the stored hash was cleared", (await callProbe("clearTicketHash", KEY)) === true, "");
    await callProbe("rewind", { roundAgoMs: 700_000 });
    await callProbe("navigate", { itemGuid: lineGuid });
    const again = await waitFor(rowExpr, 25_000);
    check("a second complete round rewrote the record", Boolean(again), again ? "" : "Jira hash still empty after 25 s");
    const line = await callProbe("readLine", userNote);
    check("the user's own note above the marker survived the rewrite", Boolean(line && /my own note/.test(JSON.stringify(line.segments))), "");
    check("the plugin area was replaced exactly once", again?.texts.length === seeded.texts.length, `${seeded.texts.length} -> ${again?.texts.length} lines`);
  });

  if (!only || only.includes("CUJ6")) await cuj("CUJ6", async (check) => {
    if (!scratch) throw new Error("run CUJ3 first");
    await setAuth({ ...AUTH, token: "cuj-bad-canary-token" });
    await pushBundle({ targets: [{ id: "cuj-t1", jql: `key = ${KEY}`, note: scratch.plain, level: "minimal" }] });
    await callProbe("rewind", { roundAgoMs: 700_000 });
    await callProbe("navigate", { itemGuid: lineGuid });
    const halted = await waitFor(`(() => { for (const el of document.querySelectorAll("*")) { if (!el.children.length && /token rejected/.test(el.textContent || "")) return true; } return null; })()`, 25_000);
    check("a 401 shows the one plain message with its fix", Boolean(halted), halted ? "" : "no token-rejected status within 25 s");
    await callProbe("rewind", { roundAgoMs: 700_000 });
    const before = await fetchCount();
    await callProbe("navigate", { itemGuid: lineGuid });
    await sleep(4000);
    check("after the halt this device sends nothing more (G6)", (await fetchCount()) === before, `${before} -> ${await fetchCount()}`);
    await setAuth(AUTH); // restore for any later journey
  });

  if (!only || only.includes("CUJ7")) await cuj("CUJ7", async (check) => {
    await setAuth(AUTH);
    await pushBundle({});
    const other = await callProbe("setup"); // a second scratch collection with no targets and no links
    await callProbe("rewind", { roundAgoMs: 700_000 }); // make a round due…
    await resetFetches();
    await callProbe("navigate", { itemGuid: other.plain }); // …but open a page with no Jira data
    await sleep(6000);
    const c7 = await fetchCount();
    check("no Jira data on screen means zero requests (G5-1)", c7 === 0, c7 === 0 ? "0 gateway calls" : `${c7} gateway calls: ${JSON.stringify(await ev("(window.__cujFetches || []).slice()"))}`.slice(0, 260));
    scratch = scratch ?? other;
    check("not run (manual or unit-proven): stale-outside-view semantics follow from the stored watermarks (CUJ7 design note Q1a)", true, "old text shows because no round ran; verified by G5-1 above and unit tests");
    // No cleanup here: the finally block below runs it on every path and prints its result. A call here trashed the
    // scratch collections with the output discarded, so that block then reported "nothing harness-owned in view".
  });
};

// ---------------------------------------------------------------- run and clean up

const found = await snapshot(ev); // before the first write; restored in the finally below
let abort = null;
try {
  // The hook alone is not enough: Thymer only accepts pushes while the hotreload-enabled key
  // names a host plugin (its restore path rebuilds the item after the reload below).
  // In the try, so a failure still restores what the run found.
  const hotReady = (await ev('typeof window.refreshPlugin')) === "function" && (await ev("localStorage.getItem('hotreload-enabled') !== null")) === true;
  if (!hotReady) {
    console.log("enabling hot reload on the host plugin…");
    execFileSync("node", [path.join(ROOT, "probes", "hotreload.mjs"), "on", "--port", String(port), "--wsguid", wsGuid, "--guid", hostGuid], { stdio: "inherit" });
    await sleep(12_000);
    if ((await waitFor('typeof window.refreshPlugin === "function" ? true : null', 30_000)) !== true) abort = "refreshPlugin never appeared after enabling hot reload";
  }
  if (!abort) await run();
} catch (e) {
  abort = String((e && e.message) || e).slice(0, 300);
} finally {
  try {
    if (!preChecked) console.log("cleanup: skipped — the workspace was not shown to be free of Jira plugin data");
    else if ((await ev('typeof window.__cuj')) === "object") {
      console.log("cleanup:", await ev("window.__cuj.cleanup()", { awaitPromise: true }));
      // A reload right after trashPlugin() drops the trash before it syncs, and the collection
      // comes back (seen live). shortcut: a fixed settle, no sync signal is exposed; raise it if a trashed collection reappears.
      await sleep(10_000);
    }
    else console.log("cleanup: no probe instance on the page — nothing trashed");
  } catch (e) { console.log("cleanup FAILED:", String((e && e.message) || e).slice(0, 200)); }
  try {
    await restore(ev, found);
    await client.Page.reload(); // Thymer rebuilds the previous plugin from the restored keys
    console.log("previous auth and hot-reload keys restored");
  } catch {
    abort ??= "restore failed: check davdittrich.jira.auth and the hotreload-* keys in this client";
  }
}

if (abort) { // cleanup already ran above; report partial results stay unwritten, as on any earlier hard failure
  console.error(`CUJ aborted: ${abort}`);
  await client.close();
  process.exit(2);
}

const dir = path.join(ROOT, "probes", "reports");
fs.mkdirSync(dir, { recursive: true });
const outFile = path.join(dir, `cuj-${platform}-${new Date().toISOString().slice(0, 10)}.json`);
let merged = results;
try {
  merged = { ...JSON.parse(fs.readFileSync(outFile, "utf8")).results, ...results };
} catch { /* first run of the day */ }
fs.writeFileSync(outFile, JSON.stringify({ platform, port, rev, ranAt: new Date().toISOString(), results: merged }, null, 2) + "\n");

if (record) {
  const md = path.join(ROOT, "docs", "probe-results.md");
  let doc = fs.readFileSync(md, "utf8");
  const today = new Date().toISOString().slice(0, 10);
  for (const [name, r] of Object.entries(results)) {
    const detail = r.checks.map((c) => `${c.pass ? "ok" : "XX"} ${c.name}`).join("; ");
    const line = `| ${name} | ${platform} | ${r.pass ? "pass" : "fail"} | ${today} @${rev} | ${detail.replace(/\|/g, "/").slice(0, 400)} |`;
    doc = recordRow(doc, name, platform, line);
  }
  fs.writeFileSync(md, doc);
  console.log(`recorded rows in docs/probe-results.md`);
}

console.log(`\nreport: ${path.relative(ROOT, outFile)}`);
const failed = Object.entries(results).filter(([, r]) => !r.pass).map(([n]) => n);
console.log(failed.length ? `FAILED: ${failed.join(", ")}` : "all run CUJs pass");
await client.close();
process.exit(failed.length ? 1 : 0);
