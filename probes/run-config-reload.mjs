#!/usr/bin/env node
// Config-reload probe: does saving the Jira plugin's own configuration reload Jira, on which client, and when?
// Usage: node probes/run-config-reload.mjs
// Drives only the web client (CDP 9222) and the desktop client (CDP 9224); no other port is accepted.
// Desktop: hot-loads probes/config-reload.js into the host slot, which saves the Jira configuration once with
// custom.probeReload added and later saves the original back. Both clients: a read-only poll over CDP tells whether
// Jira's record in the line-commands registry was replaced. Nothing is written to disk; the configuration content,
// the Jira token and davdittrich.jira.auth are never read or printed.

import { execFileSync } from 'node:child_process';
import CDP from 'chrome-remote-interface';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_GUID, WS_GUID, connect, requireThymerIds } from './page.mjs';

requireThymerIds();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WATCH_MS = 20_000;
const POLL_MS = 250;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Only the hot-reload keys: page.mjs's snapshot also covers the Jira token key, which this probe must not touch.
const KEYS = ['hotreload-enabled', 'hotreload-code', 'hotreload-config', 'hotreload-css'];

// Reload token: a non-enumerable marker on Jira's registry record. A reload registers a new record without it.
// The record is the copy of the `jira` command (registry with copy records), else the command entry itself
// (a registry made by an older build). A registry has no way to name the record otherwise.
const MARK = 'Symbol.for("thymer.k43.armed")';
const RECORD = `(() => {
	const reg = globalThis[Symbol.for("thymer.lineCommands")];
	const entry = reg?.commands?.get?.("jira");
	if (!entry) return null;
	if (entry.copy) return { rec: reg.copies?.get?.(entry.copy.plugin) ?? entry.copy, via: 'copies', guid: entry.copy.plugin };
	return { rec: entry, via: 'command-entry', guid: entry.plugin };
})()`;
const ARM = `(() => { const r = ${RECORD}; if (!r) return null; Object.defineProperty(r.rec, ${MARK}, { value: true, enumerable: false, configurable: true }); return { via: r.via, guid: r.guid ?? null }; })()`;
const POLL = `(() => { const r = ${RECORD}; return r === null ? 'none' : r.rec[${MARK}] === true ? 'same' : 'replaced'; })()`;

const targets = [{ name: 'web', port: 9222, platform: 'web' }, { name: 'desktop', port: 9224, platform: 'desktop' }];
const report = { detector: {}, pluginLookup: null, save: null, reload: {}, restore: null, restoreReload: {}, cleanup: {} };
let changed = false; // set before the save call is sent: a throw after it still leaves the config to restore
let restored = false;
const clients = {};

// Both connections first: connect() exits on a missing page, and nothing has been written yet.
for (const t of targets) clients[t.name] = await connect(CDP, { port: t.port, platform: t.platform });
const evalIn = (name, expression, opts = {}) => clients[name].Runtime.evaluate({ expression, returnByValue: true, timeout: 30_000, ...opts });
// A page exception is reported without details: the expression may hold the configuration.
const ev = async (name, expression, opts) => {
	const out = await evalIn(name, expression, opts);
	if (out.exceptionDetails) throw new Error(`page evaluation failed on ${name}`);
	return out.result.value;
};
const found = {};
for (const t of targets) found[t.name] = await ev(t.name, `${JSON.stringify(KEYS)}.map((k) => [k, localStorage.getItem(k)])`);

/** Marks Jira's current record on each client; null where no detector exists. */
async function armBoth(retryMs = 0) {
	const out = {};
	for (const t of targets) {
		const until = Date.now() + retryMs;
		out[t.name] = await ev(t.name, ARM).catch(() => null);
		while (!out[t.name] && Date.now() < until) { await sleep(500); out[t.name] = await ev(t.name, ARM).catch(() => null); }
	}
	return out;
}

/** Polls every client for WATCH_MS from t0; per client the first ms the record stopped being the marked one, else null. */
async function watch(t0) {
	const out = {};
	await Promise.all(targets.map(async (t) => {
		const res = { ms: null, firstState: null, finalState: null, pollErrors: 0 };
		out[t.name] = res;
		while (Date.now() - t0 < WATCH_MS) {
			try {
				const state = await ev(t.name, POLL);
				res.finalState = state;
				if (state !== 'same' && res.ms === null) { res.ms = Date.now() - t0; res.firstState = state; }
			} catch { res.pollErrors++; }
			await sleep(POLL_MS);
		}
	}));
	return out;
}

try {
	// Hot reload on the desktop client, enabled the way run-stage0.mjs does when its key is absent.
	if ((await ev('desktop', "localStorage.getItem('hotreload-enabled') !== null")) !== true) {
		console.error('enabling hot reload on the desktop host plugin…');
		execFileSync('node', [path.join(ROOT, 'probes', 'hotreload.mjs'), 'on', '--port', '9224', '--wsguid', WS_GUID, '--guid', HOST_GUID], { stdio: 'inherit' });
	}
	if ((await ev('desktop', 'typeof window.refreshPlugin === "function"')) !== true) { console.error('window.refreshPlugin is missing on the desktop client'); process.exitCode = 2; throw new Error('abort'); }

	const code = fs.readFileSync(path.join(ROOT, 'probes', 'config-reload.js'), 'utf8') + '\n//# sourceURL=thymer-config-reload.js';
	const conf = JSON.stringify({ ver: 1, name: 'Config reload probe', icon: 'ticket', description: 'Temporary probe. Delete after the run.' });
	const pushed = await ev('desktop', `window.refreshPlugin(${JSON.stringify(code)}, ${JSON.stringify(conf)})`, { awaitPromise: true });
	if (pushed && pushed.success === false) { console.error(`refreshPlugin refused the push: ${String(pushed.error ?? '(no detail)').slice(0, 200)}`); process.exitCode = 1; throw new Error('abort'); }
	let loaded = false;
	for (let i = 0; i < 20 && !loaded; i++) { await sleep(500); loaded = (await ev('desktop', 'Boolean(window.__k43)')) === true; }
	if (!loaded) { console.error('window.__k43 never appeared; the probe plugin did not load'); process.exitCode = 1; throw new Error('abort'); }

	// Detector first, so that a client without one stops the run before any write.
	const armed = await armBoth();
	for (const t of targets) report.detector[t.name] = armed[t.name]?.via ?? null;
	if (targets.some((t) => !armed[t.name])) { console.error('no reload detector on a client (Jira not registered in the line-commands registry); config not changed'); process.exitCode = 1; throw new Error('abort'); }
	const guid = armed.desktop.guid;

	const stamp = Date.now();
	const t0 = Date.now();
	changed = true;
	const watching = watch(t0); // polling starts with the save: the reload may land before the save call returns
	const saving = ev('desktop', `window.__k43.save(${JSON.stringify(guid)}, ${stamp})`, { awaitPromise: true, timeout: 60_000 });
	const saved = await saving.catch((err) => ({ ok: false, error: String(err.message) }));
	report.save = { ...saved, returnedAtMs: Date.now() - t0 };
	report.pluginLookup = saved.route ?? null;
	report.reload = await watching;
	if (!saved.ok) changed = Boolean(saved.error || saved.origHash); // a refusal before the save call leaves nothing to restore

	if (changed) {
		// A reload in the first window left a new record: mark it again so the restore's own reload is visible.
		const rearmed = await armBoth(10_000);
		report.restoreReload.armed = Object.fromEntries(targets.map((t) => [t.name, Boolean(rearmed[t.name])]));
		const t1 = Date.now();
		const watching2 = watch(t1);
		report.restore = await ev('desktop', 'window.__k43.restore()', { awaitPromise: true, timeout: 60_000 }).catch((err) => ({ ok: false, error: String(err.message) }));
		restored = report.restore.ok === true;
		report.restoreReload = { ...report.restoreReload, ...(await watching2) };
	}
} catch (err) {
	if (err.message !== 'abort') { console.error(`run failed: ${err.message}`); process.exitCode = 1; }
} finally {
	if (changed && !restored) {
		// Last try: the probe holds the original in memory, so this works only while it is still loaded.
		report.restore = await ev('desktop', 'window.__k43.restore()', { awaitPromise: true, timeout: 60_000 }).catch(() => ({ ok: false, error: 'probe not reachable' }));
		restored = report.restore.ok === true;
		if (!restored) { console.error('RESTORE FAILED: the Jira configuration may still carry custom.probeReload; remove that one key by hand'); process.exitCode = 1; }
	}
	for (const t of targets) {
		try {
			await ev(t.name, `${JSON.stringify(found[t.name])}.forEach(([k, v]) => v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v))`);
			await clients[t.name].Page.reload(); // Thymer rebuilds the previous plugin from the restored keys
			report.cleanup[t.name] = 'restored';
		} catch { report.cleanup[t.name] = 'FAILED: check the hotreload-* keys'; process.exitCode = 1; }
		await clients[t.name].close().catch(() => {});
	}
	console.log(JSON.stringify(report, null, 2));
}
