#!/usr/bin/env node
// Stage 0 CDP runner: injects probes/stage0.js into Thymer over the Chrome debugger and runs P0.1-P0.9.
// Usage: node probes/run-stage0.mjs --platform web|desktop [--port 9222] [--only P0.2,P0.3] [--url-match REGEX] [--wsguid GUID] [--host-guid GUID]
// Only a page on THYMER_ORIGIN (.env, probes/page.mjs) is driven; --url-match narrows that choice.
// Reads JIRA_SITE, JIRA_CLOUD_ID and a token (ATLASSIAN_TOKEN or JIRA_TOKEN), optional JIRA_TEST_KEY, from .env; never prints them.
// Enables hot reload itself when the key is absent. Every exit restores the token and hot-reload keys it
// found and reloads the page (thymer-jira-bxb, by7.23).

import { execFileSync } from 'node:child_process';
import CDP from 'chrome-remote-interface';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HOST_GUID, WS_GUID, connect, probeEnv, requireThymerIds, restore, revision, snapshot } from './page.mjs';
import { keyRedactor } from './fixture-keys.mjs';
import { scrub } from './scrub.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({ options: { platform: { type: 'string' }, port: { type: 'string' }, only: { type: 'string' }, 'url-match': { type: 'string' }, wsguid: { type: 'string' }, 'host-guid': { type: 'string' } } });

const platform = args.platform ?? 'web';
const port = Number(args.port ?? 9222);
const only = args.only ? String(args.only).split(',') : null;
requireThymerIds(); // before any work or connection
const rev = revision(); // read before the run: the code it tests (the Date cell of its rows)
console.log(`testing ${rev}`);

const e = probeEnv(ROOT, "cloudId");
if (e.missing.length) { console.error(`.env needs ${e.missing.join(', ')}`); process.exit(2); }
const { site, token } = e;

const PROBE_TIMEOUT_MS = { 'P0.4': 180_000, 'P0.5': 120_000, 'P0.9': 120_000 };

const client = await connect(CDP, { port, match: args['url-match'], platform });
const { Runtime } = client;

async function evaluate(expression, { awaitPromise = false, timeout = 30_000 } = {}) {
	return Runtime.evaluate({ expression, awaitPromise, returnByValue: true, timeout });
}

const ev = async (expression) => {
	const out = await evaluate(expression);
	if (out.exceptionDetails) throw new Error('page evaluation failed'); // no details: the expression may hold the token
	return out.result.value;
};
const found = await snapshot(ev); // before the first write; restored in the finally below

// Thymer only accepts pushes while the hotreload-enabled localStorage key names a host plugin, and
// refreshPlugin appears after that reload. Enable it when absent (thymer-jira-bxb).
const wsGuid = args.wsguid ?? WS_GUID;
const hostGuid = args["host-guid"] ?? HOST_GUID;

runAfterSnapshot: try {
	if ((await ev("localStorage.getItem('hotreload-enabled') !== null")) !== true) {
		console.log("enabling hot reload on the host plugin…");
		execFileSync("node", [path.join(ROOT, "probes", "hotreload.mjs"), "on", "--port", String(port), "--wsguid", wsGuid, "--guid", hostGuid], { stdio: "inherit" });
	}

	// A plugin with Hot Reload enabled must exist; refreshPlugin is only present then (same contract as dev.js).
	const hasHook = await evaluate('typeof window.refreshPlugin === "function"');
	if (hasHook.result.value !== true) {
		console.error('window.refreshPlugin is not available on this page.');
		console.error('Enable Hot Reload once for any installed plugin (Command Palette > Plugins > Edit Code > Developer Tools > Enable Plugin Hot Reload), then rerun.');
		process.exitCode = 2; break runAfterSnapshot;
	}

	// Credentials go straight into localStorage; they never appear in stdout or result files.
	await evaluate(`localStorage.setItem(${JSON.stringify('davdittrich.jira.auth')}, ${JSON.stringify(JSON.stringify({ site, token, cloudId: e.cloudId }))})`);
	if (e.testKey) await evaluate(`window.__stage0TestKey = ${JSON.stringify(e.testKey)}`);

	const code = fs.readFileSync(path.join(ROOT, 'probes', 'stage0.js'), 'utf8') + '\n//# sourceURL=thymer-stage0.js';
	const config = JSON.stringify({ ver: 1, name: 'Jira Stage 0 probe', icon: 'ticket', description: 'Temporary probe for P0.1-P0.9. Delete after the run.' });
	const pushed = await evaluate(`window.refreshPlugin(${JSON.stringify(code)}, ${JSON.stringify(config)})`, { awaitPromise: true });
	if (pushed.exceptionDetails) { console.error('refreshPlugin threw:', JSON.stringify(pushed.exceptionDetails).slice(0, 300)); process.exitCode = 1; break runAfterSnapshot; }
	// A refused push returns without throwing; surface Thymer's own error instead of waiting out the load loop.
	const pushedValue = pushed.result?.value;
	if (pushedValue && pushedValue.success === false) { console.error(`refreshPlugin refused the push: ${String(pushedValue.error ?? "(no detail)").slice(0, 300)}`); process.exitCode = 1; break runAfterSnapshot; }

	let loaded = false;
	for (let i = 0; i < 20 && !loaded; i++) {
		await new Promise((r) => setTimeout(r, 500));
		const probe = await evaluate('Boolean(window.__stage0)');
		loaded = probe.result.value === true;
	}
	if (!loaded) { console.error('window.__stage0 never appeared; the throwaway plugin did not load'); process.exitCode = 1; break runAfterSnapshot; }

	const ids = only ?? ['P0.1', 'P0.2', 'P0.3', 'P0.4', 'P0.5', 'P0.6', 'P0.7', 'P0.8', 'P0.9'];
	const results = {};
	for (const id of ids) {
		const started = Date.now();
		const out = await evaluate(`window.__stage0.runProbe(${JSON.stringify(id)})`, { awaitPromise: true, timeout: PROBE_TIMEOUT_MS[id] ?? 60_000 });
		if (out.exceptionDetails) { results[id] = { probe: id, pass: false, checks: [{ name: 'evaluate', pass: false, detail: JSON.stringify(out.exceptionDetails).slice(0, 300) }] }; continue; }
		results[id] = out.result.value;
		const r = results[id];
		console.log(`${r.pass ? 'PASS' : 'FAIL'} ${id} (${Math.round((Date.now() - started) / 1000)} s)`);
		for (const c of r.checks ?? []) console.log(`  ${c.pass ? 'ok ' : 'XX '} ${c.name}: ${String(c.detail).slice(0, 200)}`);

		if (id === 'P0.7') {
			const fixtures = await evaluate('window.__stage0.fixtureIssues ?? []');
			const issues = fixtures.result.value ?? [];
			fs.mkdirSync(path.join(ROOT, 'test', 'fixtures'), { recursive: true });
			const redact = keyRedactor(); // placeholder project keys before any name or body is written
			for (const raw of issues) {
				const issue = redact(raw);
				const file = path.join(ROOT, 'test', 'fixtures', `issue-${issue.key}.json`);
				fs.writeFileSync(file, JSON.stringify(scrub(issue), null, 2) + '\n');
				console.log(`  fixture: ${path.relative(ROOT, file)}`);
			}
		}
	}

	const dir = path.join(ROOT, 'probes', 'reports');
	fs.mkdirSync(dir, { recursive: true });
	const outFile = path.join(dir, `stage0-${platform}-${new Date().toISOString().slice(0, 10)}.json`);
	// Partial reruns (--only) merge into the day's report instead of erasing earlier probes.
	let merged = results;
	try {
		const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
		merged = { ...prev.results, ...results };
	} catch { /* first run of the day */ }
	fs.writeFileSync(outFile, JSON.stringify({ platform, port, rev, ranAt: new Date().toISOString(), results: merged }, null, 2) + '\n');

	const required = ids.filter((id) => id !== 'P0.1');
	const failed = required.filter((id) => results[id] && !results[id].pass);
	console.log(`\nreport: ${path.relative(ROOT, outFile)}`);
	console.log(failed.length ? `FAILED: ${failed.join(', ')}` : 'all required probes pass (P0.1 optional per G7)');
	process.exitCode = failed.length ? 1 : 0;
} finally {
	try {
		await restore(ev, found);
		await client.Page.reload(); // Thymer rebuilds the previous plugin from the restored keys
	} catch {
		console.error('restore FAILED: check davdittrich.jira.auth and the hotreload-* keys in this client');
		process.exitCode = 1;
	}
	await client.close();
}