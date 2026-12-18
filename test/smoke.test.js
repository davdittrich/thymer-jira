// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('plugin manifests are valid JSON with the expected identity', () => {
	const manifest = JSON.parse(fs.readFileSync(new URL('../thymer-plugin.json', import.meta.url), 'utf8'));
	assert.equal(manifest.id, 'davdittrich.jira');
	assert.deepEqual(manifest.files, { config: 'plugin.json', js: 'dist/plugin.js' });
	const config = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
	assert.equal(config.ver, 1);
});

test('no Error literal in plugin.js or src/ doubles the "Jira:" status prefix', () => {
	// Scopes to what it enforces (thymer-jira-dsq): plugin.js cannot be imported under Node (it
	// extends the AppPlugin global), so this statically checks that no thrown or pushed Error
	// literal carries the prefix describe() adds. Status strings built outside an Error (status-bar
	// and say() lines) are not covered by this scan.
	const files = ['plugin.js', ...fs.readdirSync('src').filter((f) => f.endsWith('.js')).map((f) => `src/${f}`)];
	const doubled = [];
	for (const f of files) {
		const m = fs.readFileSync(f, 'utf8').match(/new Error\((["'`])Jira[: ]/g);
		if (m) doubled.push(`${f}: ${m.join(', ')}`);
	}
	assert.deepEqual(doubled, []);
});