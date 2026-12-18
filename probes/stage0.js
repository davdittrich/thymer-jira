// Stage 0 probes P0.1-P0.9 per docs/designs/jira.md ("probes/stage0.js"). Throwaway: not bundled, not shipped.
// Loaded into Thymer by probes/run-stage0.mjs over CDP; each probe returns one JSON-serialisable result.
// The token is read from localStorage (or injected by the runner) and never appears in any result or log line.

const STAGE0_AUTH_KEY = 'davdittrich.jira.auth';
const STAGE0_GATEWAY = 'https://api.atlassian.com';
const STAGE0_PROBES = ['P0.1', 'P0.2', 'P0.3', 'P0.4', 'P0.5', 'P0.6', 'P0.7', 'P0.8', 'P0.9'];
const STAGE0_SEARCH_FIELDS = ['summary', 'description', 'status', 'priority', 'assignee', 'reporter', 'issuetype', 'fixVersions', 'updated', 'created', 'comment'];

/** Removes the token in its raw, URI-encoded and JSON-escaped forms from a string. */
function stage0Redact(text, token) {
	let out = String(text);
	if (!token) return out;
	for (const form of [token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)]) {
		out = out.split(form).join('***');
	}
	return out;
}

class Plugin extends AppPlugin {
	onLoad() {
		window.__stage0 = this;
		this.results = {};
		for (const id of STAGE0_PROBES) {
			this.ui.addCommandPaletteCommand({ label: `Jira Stage 0: run ${id}`, icon: 'ticket', onSelected: () => this.runProbe(id) });
		}
		this.ui.addStatusBarItem({ label: 'Jira Stage 0', icon: 'ticket', tooltip: 'Run all Stage 0 probes', onClick: () => this.runAll() });
	}

	auth() {
		const injected = window.__stage0Auth ?? null;
		let stored = null;
		try { stored = JSON.parse(localStorage.getItem(STAGE0_AUTH_KEY) ?? 'null'); } catch { /* reported as missing below */ }
		const auth = stored ?? injected;
		return auth?.site && auth?.token ? { site: String(auth.site).replace(/^https?:\/\//, '').replace(/\/+$/, ''), token: auth.token, cloudId: auth.cloudId ?? null } : null;
	}

	check(checks, name, pass, detail) { checks.push({ name, pass: Boolean(pass), detail }); }

	/**
	 * GET /search/jql: the only search transport that works from a Thymer origin.
	 * Atlassian answers POST /search/jql with 403 "XSRF check failed" whenever the
	 * User-Agent carries a full browser signature and no session cookies (verified by
	 * curl bisection 2026-12-15: bare or custom UAs pass, Chrome/Safari UAs do not),
	 * and fetch cannot override the UA. GET is unaffected. `fields` must be one
	 * comma-joined parameter; repeated fields parameters clobber each other.
	 */
	async search(auth, { jql, maxResults, fields, nextPageToken }) {
		const qs = new URLSearchParams({ jql });
		if (maxResults) qs.set('maxResults', String(maxResults));
		if (fields) qs.set('fields', fields.join(','));
		if (nextPageToken) qs.set('nextPageToken', nextPageToken);
		return this.call(auth, `/rest/api/3/search/jql?${qs.toString()}`);
	}

	/** One gateway call with timing and the rate-limit headers Stage 0 records. */
	async call(auth, path, { method = 'GET', body = undefined, token = auth?.token } = {}) {
		const url = `${STAGE0_GATEWAY}/ex/jira/${auth.cloudId}${path}`;
		const started = performance.now();
		try {
			const res = await fetch(url, {
				method, redirect: 'error', signal: AbortSignal.timeout(30000),
				headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const raw = await res.text();
			let parsed;
			try { parsed = JSON.parse(raw); } catch { parsed = raw.slice(0, 400); }
			return {
				status: res.status, ms: Math.round(performance.now() - started),
				headers: {
					retryAfter: res.headers.get('Retry-After'),
					xRateLimitLimit: res.headers.get('X-RateLimit-Limit'),
					xRateLimitRemaining: res.headers.get('X-RateLimit-Remaining'),
					xRateLimitReset: res.headers.get('X-RateLimit-Reset'),
				},
				body: typeof parsed === 'string' ? stage0Redact(parsed, auth?.token) : parsed,
			};
		} catch (error) {
			return { status: 0, ms: Math.round(performance.now() - started), headers: { retryAfter: null, xRateLimitLimit: null, xRateLimitRemaining: null, xRateLimitReset: null }, networkError: stage0Redact(error, auth?.token) };
		}
	}

	async runProbe(id) {
		const auth = this.auth();
		if (!auth && id !== 'P0.4') return { probe: id, pass: false, checks: [{ name: 'auth', pass: false, detail: `no ${STAGE0_AUTH_KEY} in localStorage and none injected` }] };
		const fn = { 'P0.1': this.p01, 'P0.2': this.p02, 'P0.3': this.p03, 'P0.4': this.p04, 'P0.5': this.p05, 'P0.6': this.p06, 'P0.7': this.p07, 'P0.8': this.p08, 'P0.9': this.p09 }[id];
		const checks = [];
		try {
			await fn.call(this, auth, checks);
		} catch (error) {
			this.check(checks, 'probe-crash', false, stage0Redact(error?.stack ?? error, auth?.token));
		}
		const result = { probe: id, pass: checks.length > 0 && checks.every((c) => c.pass), at: new Date().toISOString(), client: { ua: navigator.userAgent.slice(0, 120), href: location.href.slice(0, 80) }, checks };
		this.results[id] = result;
		return result;
	}

	async runAll() {
		for (const id of STAGE0_PROBES) await this.runProbe(id);
		return this.results;
	}

	// P0.1: tenant_info CORS check from the Thymer origin. Optional when a pasted cloudId works (G7).
	async p01(auth, checks) {
		const url = `https://${auth.site}/_edge/tenant_info`;
		const started = performance.now();
		try {
			const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
			const body = await res.json().catch(() => null);
			this.check(checks, 'tenant_info status', res.status === 200, `status ${res.status}`);
			this.check(checks, 'cloudId in body', Boolean(body?.cloudId), body?.cloudId ? 'present' : 'missing');
		} catch (error) {
			this.check(checks, 'tenant_info reachable', false, stage0Redact(error, auth.token));
		}
		checks[0].detail += `, ${Math.round(performance.now() - started)} ms`;
	}

	// P0.2: /myself with a valid and a bad token; 401 must carry readable rate-limit headers.
	async p02(auth, checks) {
		const ok = await this.call(auth, '/rest/api/3/myself');
		this.check(checks, 'myself 200', ok.status === 200 && ok.body?.accountId, `status ${ok.status}`);
		this.timeZone = ok.body?.timeZone ?? null;
		const bad = await this.call(auth, '/rest/api/3/myself', { token: `${auth.token.slice(0, 4)}invalid` });
		this.check(checks, 'bad token 401', bad.status === 401, `status ${bad.status}`);
		// Observation, not a gate: record whether 401 carries rate-limit headers at all.
		this.check(checks, 'recorded, not asserted: 401 rate headers present', true, bad.headers.retryAfter !== null || bad.headers.xRateLimitLimit !== null ? JSON.stringify(bad.headers) : 'none on 401');
	}

	// P0.3: /search/jql paging over two pages, fields variants, comment cap, updated filter in myself.timeZone.
	// exampleco rejects unbounded JQL (400), so every probe query carries a restriction.
	async p03(auth, checks) {
		const jql = 'updated >= -30d ORDER BY updated DESC';
		const post = await this.call(auth, '/rest/api/3/search/jql', { method: 'POST', body: { jql, maxResults: 1, fields: STAGE0_SEARCH_FIELDS } });
		this.check(checks, 'POST /search/jql from browser (recorded)', true, `status ${post.status}${post.status === 403 ? ' — UA-based XSRF block; GET is the transport' : ''}`);
		const page1 = await this.search(auth, { jql, maxResults: 2, fields: STAGE0_SEARCH_FIELDS });
		this.check(checks, 'GET search 200', page1.status === 200, `status ${page1.status} ${typeof page1.body === 'string' ? String(page1.body).slice(0, 120) : ''}`);
		const issues = page1.body?.issues ?? [];
		this.check(checks, 'page has issues', issues.length > 0, `${issues.length} issues`);
		if (page1.body?.nextPageToken && issues.length >= 2) {
			const page2 = await this.search(auth, { jql, maxResults: 2, fields: STAGE0_SEARCH_FIELDS, nextPageToken: page1.body.nextPageToken });
			this.check(checks, 'nextPageToken pages', page2.status === 200 && (page2.body?.issues ?? []).length > 0, `status ${page2.status}`);
		} else {
			this.check(checks, 'nextPageToken pages', false, 'no nextPageToken on a 2-issue page');
		}
		const keysOnly = await this.search(auth, { jql, maxResults: 5, fields: ['key'] });
		this.check(checks, 'fields=[key]', keysOnly.status === 200 && (keysOnly.body?.issues ?? []).every((i) => i.key), `status ${keysOnly.status}`);
		const big = await this.search(auth, { jql, maxResults: 150, fields: STAGE0_SEARCH_FIELDS });
		const commentCounts = (big.body?.issues ?? []).map((i) => i.fields?.comment).filter((c) => c && Array.isArray(c.comments));
		this.check(checks, 'page size with fields (Q1)', big.status === 200, `maxResults 150 -> status ${big.status}, ${big.body?.issues?.length ?? '?'} issues, comment arrays: ${commentCounts.length}, max comments in one issue: ${Math.max(0, ...commentCounts.map((c) => c.comments.length))}, totals seen: ${JSON.stringify([...new Set(commentCounts.map((c) => c.total))].slice(0, 5))}`);
		if (!this.timeZone) { const me = await this.call(auth, '/rest/api/3/myself'); this.timeZone = me.body?.timeZone ?? null; }
		if (this.timeZone) {
			const now = new Date(Date.now() - 3600_000);
			const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(now);
			const filtered = await this.search(auth, { jql: `updated >= "${stamp}" ORDER BY updated DESC`, maxResults: 5, fields: ['key', 'updated'] });
			this.check(checks, 'updated >= filter in myself.timeZone', filtered.status === 200, `status ${filtered.status}, jql stamp "${stamp}" (${this.timeZone})`);
		} else {
			this.check(checks, 'updated >= filter in myself.timeZone', false, 'no myself.timeZone from P0.2');
		}
	}

	// P0.4: SDK runtime checks: fetch, AbortSignal.timeout, localStorage, CSP, fetch after 65 s background.
	async p04(_auth, checks) {
		this.check(checks, 'fetch', typeof fetch === 'function', typeof fetch);
		this.check(checks, 'AbortSignal.timeout', typeof AbortSignal?.timeout === 'function', typeof AbortSignal?.timeout);
		let lsOk = false;
		try { const key = 'davdittrich.jira.probe-p04'; localStorage.setItem(key, '1'); lsOk = localStorage.getItem(key) === '1'; localStorage.removeItem(key); } catch { /* below */ }
		this.check(checks, 'localStorage round-trip', lsOk, String(lsOk));
		try {
			await fetch('https://example.com/', { mode: 'no-cors', signal: AbortSignal.timeout(10000) });
			this.check(checks, 'recorded, not asserted: CSP allows a cross-origin no-cors fetch', true, 'resolved (opaque reply)');
		} catch (error) {
			this.check(checks, 'CSP allows a cross-origin no-cors fetch', false, stage0Redact(error, _auth?.token));
		}
		const auth = this.auth();
		if (auth) {
			await new Promise((resolve) => setTimeout(resolve, 65_000));
			const late = await this.call(auth, '/rest/api/3/myself');
			this.check(checks, 'fetch after 65 s background', late.status === 200, `status ${late.status}`);
		} else {
			this.check(checks, 'fetch after 65 s background', false, 'no auth to call with');
		}
	}

	// P0.5: rate-limit headers under normal pacing: 20 sequential /myself calls, stop at the first 429.
	async p05(auth, checks) {
		const seen = [];
		let limited = false;
		for (let i = 0; i < 20 && !limited; i++) {
			const res = await this.call(auth, '/rest/api/3/myself');
			seen.push({ status: res.status, retryAfter: res.headers.retryAfter, remaining: res.headers.xRateLimitRemaining });
			if (res.status === 429) { limited = true; this.check(checks, '429 Retry-After readable', res.headers.retryAfter !== null, JSON.stringify(res.headers)); }
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		this.check(checks, '20 sequential calls, all 200', seen.length === 20 && seen.every((s) => s.status === 200), `statuses: ${[...new Set(seen.map((s) => s.status))].join(', ')}`);
		checks.push({ name: 'raw', pass: true, detail: JSON.stringify(seen.slice(0, 3).concat(seen.length > 6 ? [seen[seen.length - 1]] : [])) });
	}

	// P0.6: token scope across search and issue endpoints (403 vs 200).
	async p06(auth, checks) {
		const search = await this.search(auth, { jql: 'updated >= -30d ORDER BY updated DESC', maxResults: 1, fields: ['key'] });
		this.check(checks, 'search scope', search.status === 200, `status ${search.status}`);
		const testKey = window.__stage0TestKey ?? search.body?.issues?.[0]?.key;
		if (testKey) {
			const issue = await this.call(auth, `/rest/api/3/issue/${encodeURIComponent(testKey)}`);
			this.check(checks, 'issue read scope', issue.status === 200 || issue.status === 403, `GET /issue/${testKey} -> ${issue.status}`);
		} else {
			this.check(checks, 'issue read scope', false, 'no test key and search returned none');
		}
	}

	// P0.7: raw JSON of real issues with rich ADF and comments for test fixtures (runner redacts PII).
	async p07(auth, checks) {
		const res = await this.search(auth, { jql: 'updated >= -30d ORDER BY updated DESC', maxResults: 30, fields: STAGE0_SEARCH_FIELDS });
		this.check(checks, 'search for fixture candidates', res.status === 200, `status ${res.status}`);
		const issues = res.body?.issues ?? [];
		const score = (issue) => {
			const adf = JSON.stringify(issue.fields?.description ?? {});
			return [/"table"/.test(adf), /"codeBlock"/.test(adf), /"media(Inline|Group)"/.test(adf), /"mention"/.test(adf), (issue.fields?.comment?.comments ?? []).length > 0].filter(Boolean).length;
		};
		const picked = issues.map((issue) => ({ issue, score: score(issue) })).sort((a, b) => b.score - a.score).slice(0, 5).map(({ issue }) => issue);
		this.check(checks, 'found issues covering rich nodes', picked.length >= 1 && picked.some((i) => score(i) > 0), `picked ${picked.length} of ${issues.length}; best score ${picked[0] ? score(picked[0]) : '-'}`);
		checks.push({ name: 'fixtures', pass: picked.length >= 1, detail: JSON.stringify({ count: picked.length, keys: picked.map((i) => i.key) }) });
		this.fixtureIssues = picked;
	}

	// P0.8: SDK write surface in a scratch collection (created and trashed).
	async p08(auth, checks) {
		const events = [];
		for (const name of ['lineitem.created', 'lineitem.updated', 'collection.updated']) {
			this.events.on(name, (ev) => events.push({ name, isLocal: ev.source?.isLocal ?? ev.isLocal ?? null, trashed: ev.trashed ?? null }));
		}
		const collection = await this.data.createCollection();
		this.check(checks, 'createCollection', Boolean(collection), collection ? String(collection.getGuid?.() ?? 'ok') : 'null');
		if (!collection) return;
		try {
			const recGuid = collection.createRecord('Stage 0 scratch');
			this.check(checks, 'createRecord (sync guid)', Boolean(recGuid), String(recGuid));
			let record = null;
			for (let i = 0; i < 10 && !record; i++) { await new Promise((r) => setTimeout(r, 300)); record = this.data.getRecord(recGuid); }
			this.check(checks, 'scratch record exists', Boolean(record), record ? 'ok' : 'none');
			if (record) {
				let mdOk;
				try { mdOk = await record.insertFromMarkdown('- top\n  - nested leaf\n', null, null); } catch (error) { mdOk = `threw: ${stage0Redact(error?.message ?? error, auth?.token)}`; }
				this.check(checks, 'insertFromMarkdown', mdOk === true, `returned ${String(mdOk)}`);
				let items = [];
				for (let i = 0; i < 15 && items.length < 2; i++) { await new Promise((r) => setTimeout(r, 400)); items = await record.getLineItems(false); }
				this.check(checks, 'line items appear after insert', items.length >= 2, `${items.length} items`);
				const line = items[0] ?? null;
				if (line) {
					// A linkobj segment carries its { link, title } object in `text` (thymer-types.d.ts:2651);
					// top-level link/title fields are silently dropped by setSegments (observed live).
					const segments = [{ type: 'text', text: 'before ' }, { type: 'linkobj', text: { link: 'https://example.jira.example/browse/PROBE-1', title: 'PROBE-1 Probe' } }, { type: 'text', text: ' after' }];
					const setOk = await line.setSegments(segments);
					// Reads go through the `segments` property (thymer-types.d.ts:2345); items from
					// getLineItems have no getSegments method (observed live 2026-12-15).
					let reread = null;
					for (let i = 0; i < 8 && !reread; i++) {
						await new Promise((resolve) => setTimeout(resolve, 400));
						const rs = await record.getLineItems(false);
						const segs = rs?.[0]?.segments;
						if (Array.isArray(segs) && segs.length) reread = segs;
					}
					this.check(checks, 'linkobj setSegments read-back', Boolean(setOk) && JSON.stringify(reread).includes('linkobj'), `set ${setOk}, read ${JSON.stringify(reread)?.slice(0, 160)}`);
					const titleSet = record.prop('title')?.set?.('Stage 0 renamed');
					if (titleSet?.then) await titleSet;
					this.check(checks, 'recorded, not asserted: record.prop(title).set', true, 'call returned without throwing');
				} else {
					this.check(checks, 'linkobj setSegments read-back', false, 'no line item on the scratch record');
				}
				// Bottom-up child deletion: a leaf deletes, its parent is rejected while it still has children.
				try {
					const all = await record.getLineItems(false);
					const leaf = all[all.length - 1];
					const leafDel = leaf ? await leaf.delete() : null;
					let parentRejected = 'n/a';
					if (all.length >= 2) { try { parentRejected = String(await all[0].delete()); } catch (error) { parentRejected = `threw: ${String(error?.message ?? error).slice(0, 60)}`; } }
					this.check(checks, 'bottom-up child deletion', leafDel === true, `leaf delete -> ${String(leafDel)}, parent delete -> ${parentRejected}`);
				} catch (error) {
					this.check(checks, 'bottom-up child deletion', false, stage0Redact(error?.message ?? error, auth?.token));
				}
			}
		} catch (error) {
			this.check(checks, 'write surface', false, stage0Redact(error?.message ?? error, auth?.token));
		}
		try { collection.trashPlugin(); this.check(checks, 'recorded, not asserted: scratch collection cleanup', true, 'trashPlugin() called'); } catch (error) {
			this.check(checks, 'scratch collection cleanup', false, stage0Redact(error?.message ?? error, auth?.token));
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
		checks.push({ name: 'events seen', pass: true, detail: JSON.stringify(events.slice(0, 8)) });
	}

	// P0.9: longest key in (...) clause /search/jql accepts, plus a missing-key behaviour check.
	async p09(auth, checks) {
		let low = 0;
		let high = 16;
		const accepts = async (n) => {
			const keys = Array.from({ length: n }, (_, i) => `ZZZPROBE-${i + 1}`);
			const res = await this.search(auth, { jql: `key in (${keys.join(', ')})`, maxResults: 1, fields: ['key'] });
			return res.status === 200 || res.status === 204;
		};
		while (high <= 1024 && await accepts(high)) { low = high; high *= 2; }
		this.check(checks, 'key in (...) size bound', low > 0, `largest accepted >= ${low}, first rejection at ${high > 1024 ? '>1024' : high}`);
		let realKey = window.__stage0TestKey;
		let foundStatus = 'none';
		if (!realKey) {
			const found = await this.search(auth, { jql: 'updated >= -30d ORDER BY updated DESC', maxResults: 1, fields: ['key'] });
			foundStatus = String(found.status);
			realKey = found.body?.issues?.[0]?.key;
		}
		if (!realKey) {
			this.check(checks, 'key in (valid, missing) behaviour', false, `no real key from search (status ${foundStatus}) or JIRA_TEST_KEY`);
			return;
		}
		const mixed = await this.search(auth, { jql: `key in (${realKey}, MISSING-99999)`, maxResults: 5, fields: ['key'] });
		this.check(checks, 'recorded, not asserted: key in (valid, missing) behaviour', true, `status ${mixed.status} (recorded; design expects a 400)`);
	}
}