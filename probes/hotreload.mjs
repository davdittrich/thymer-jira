#!/usr/bin/env node
// Enables or removes Thymer plugin hot reload over CDP without any UI interaction.
// It writes (or removes) the same localStorage key the "Enable Plugin Hot Reload"
// button writes and reloads the page; Thymer's restoreHotReloadState then rebuilds
// the active item from { wsguid, guid } (observed in the app bundle 2026-12-15).
// Usage: node probes/hotreload.mjs on|off --port 9222 [--wsguid GUID] [--guid PLUGIN_GUID]
// With 'on' and no guids it resolves them via the Thymer desktop MCP server (port 13100)
// or fails with instructions.

import CDP from 'chrome-remote-interface';
import { parseArgs } from 'node:util';
import { connect } from './page.mjs';

const { values: args, positionals } = parseArgs({ options: { port: { type: 'string' }, wsguid: { type: 'string' }, guid: { type: 'string' } }, allowPositionals: true });
const mode = positionals[0];
if (mode !== 'on' && mode !== 'off') {
	console.error('usage: node probes/hotreload.mjs on|off [--port PORT] [--wsguid GUID] [--guid GUID]');
	process.exit(2);
}
const port = Number(args.port ?? 9222);

let { wsguid, guid } = args;
if (mode === 'on' && (!wsguid || !guid)) {
	// Resolve through the desktop MCP server when available.
	try {
		const call = async (name, a) => {
			const res = await fetch('http://127.0.0.1:13100/mcp', {
				method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } }),
			});
			const text = await res.text();
			return JSON.parse(text.replace(/^event: message\n?/m, '').replace(/^data: /m, '')).result.structuredContent ?? JSON.parse(text.match(/"text":"([\s\S]*)"$/)?.[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') ?? '{}');
		};
		const ws = await call('list_workspaces', {});
		wsguid ??= ws.workspaces?.find((w) => w.is_focused)?.guid ?? ws.active_workspace_guid;
		if (!guid && wsguid) {
			const plugins = await call('list_plugins', { workspace: wsguid });
			const all = plugins.global_plugins ?? [];
			if (all.length > 1) console.warn(`WARNING: ${all.length} global plugins installed; auto-picking "${all[0]?.name}" — pass --guid to choose deliberately.`);
			guid = all[0]?.guid;
		}
	} catch { /* fall through to the error below */ }
}

const client = await connect(CDP, { port });
const { Runtime, Page } = client;
await Runtime.enable(); await Page.enable();

if (mode === 'on') {
	if (!wsguid || !guid) { console.error('need --wsguid and --guid (or the desktop MCP server on 13100)'); process.exit(2); }
	await Runtime.evaluate({ expression: `localStorage.setItem('hotreload-enabled', ${JSON.stringify(JSON.stringify({ wsguid, guid }))})` });
	console.log(`hotreload-enabled set for ${guid} in ${wsguid}; reloading`);
} else {
	await Runtime.evaluate({ expression: `['hotreload-enabled','hotreload-code','hotreload-config','hotreload-css'].forEach((k) => localStorage.removeItem(k)); 'removed'` });
	console.log('hot-reload keys removed; reloading');
}
await Page.reload({ ignoreCache: false });
await new Promise((r) => setTimeout(r, 10000));
const ping = await Runtime.evaluate({ expression: 'window.debugPing ? JSON.stringify(window.debugPing()) : "no debugPing yet"', returnByValue: true, timeout: 15000 }).catch(() => ({ result: { value: 'eval failed' } }));
console.log('state:', ping.result?.value);
await client.close();
process.exit(0);