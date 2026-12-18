// Probe plugin: does saving a plugin's configuration reload that plugin, and on which devices?
// Hot-loaded into the host slot by probes/run-config-reload.mjs on the desktop client only.
// The target is the Jira plugin's own configuration. It holds the user's site, queries and note guids,
// so the original lives in this object's memory alone and only a hash and a byte count leave it.

/** Key-sorted JSON: two configs with the same content give the same text whatever their key order. */
function k43Canon(value) {
	return JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
}

async function k43Hash(text) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('');
}

class Plugin extends AppPlugin {
	onLoad() {
		window.__k43 = this;
		this.orig = null; // the configuration as found, deep-copied; never printed
		this.guid = null;
	}

	onUnload() {
		if (window.__k43 === this) delete window.__k43;
	}

	/** The Jira plugin: by the guid the line-commands registry gave, else by the one global plugin named "Jira". */
	async find(guid) {
		let plugin = guid ? this.data.getPluginByGuid(guid) : null; // DataAPI.getPluginByGuid, thymer-types.d.ts:451
		if (plugin) return { plugin, route: 'guid' };
		const named = (await this.data.getAllGlobalPlugins()).filter((p) => p.getName() === 'Jira'); // d.ts:422, getName :2306
		if (named.length === 1) return { plugin: named[0], route: 'name' };
		return { plugin: null, route: `none (${named.length} named Jira)` };
	}

	/** Saves the configuration once with custom.probeReload added. Refuses a second call before restore(). */
	async save(guid, stamp) {
		if (this.orig) return { ok: false, reason: 'already saved; restore first' };
		const { plugin, route } = await this.find(guid);
		if (!plugin) return { ok: false, route };
		const conf = plugin.getConfiguration(); // d.ts:2299
		this.orig = JSON.parse(JSON.stringify(conf));
		this.guid = guid ?? plugin.getGuid(); // d.ts:2292
		const text = k43Canon(this.orig);
		const info = { route, origHash: await k43Hash(text), origBytes: text.length };
		const saved = await plugin.saveConfiguration({ ...conf, custom: { ...(conf.custom ?? {}), probeReload: stamp } }); // d.ts:2933
		return { ok: saved !== false, saved, ...info };
	}

	/** Saves the original back unchanged, then checks (up to 5 s) that the stored configuration matches its hash. */
	async restore() {
		if (!this.orig) return { ok: false, reason: 'nothing saved' };
		const { plugin, route } = await this.find(this.guid);
		if (!plugin) return { ok: false, route };
		const want = await k43Hash(k43Canon(this.orig));
		const saved = await plugin.saveConfiguration(this.orig);
		let matches = false;
		for (let i = 0; i < 20 && !matches; i++) {
			await new Promise((r) => setTimeout(r, 250));
			const now = (await this.find(this.guid)).plugin;
			matches = Boolean(now) && (await k43Hash(k43Canon(now.getConfiguration()))) === want;
		}
		if (saved !== false && matches) this.orig = null;
		return { ok: saved !== false && matches, saved, matches, route };
	}
}
