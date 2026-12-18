// Maps real Jira project keys to placeholders before P0.7 writes a fixture, so no real project key reaches
// a file name or body (the repository is public). The scrubber keeps every string under "key" verbatim,
// so the mapping runs first. Placeholders follow the order of first appearance in one run, never the real
// key, so they reveal nothing about it.

const PLACEHOLDERS = ["DEMO", "DEMOPL", "DEMOFR", "DEMAL", "DEMOTT", "DMO"];
const KEY = /^([A-Z][A-Z0-9_]*)(-\d+)?$/;

/** One redactor per run: the same real project key always maps to the same placeholder. @returns {(issue: any) => any} */
export function keyRedactor() {
	/** @type {Map<string, string>} */
	const map = new Map();
	/** @param {string} project */
	const place = (project) => {
		let p = map.get(project);
		if (p === undefined) {
			const n = map.size;
			p = n < PLACEHOLDERS.length ? PLACEHOLDERS[n] : `DEMO${n + 1}`; // shortcut: beyond the set, numbered; fine for a few projects
			map.set(project, p);
		}
		return p;
	};
	/** @param {any} value @param {string} key @returns {any} */
	const walk = (value, key) => {
		if (Array.isArray(value)) return value.map((v) => walk(v, ""));
		if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
		if (key === "key" && typeof value === "string") {
			const m = KEY.exec(value);
			return m ? place(m[1]) + (m[2] ?? "") : "KEY-0"; // an unparsable key is never kept
		}
		return value;
	};
	return (issue) => walk(issue, "");
}
