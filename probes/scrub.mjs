// Fail-closed scrubber for P0.7 fixture recordings (thymer-jira-jhk.1/.5). Allow-list rule:
// a string survives unchanged only under one of the ALLOWED_KEYS object keys; every other
// string has letters replaced by "x" and digits by "0" (Unicode-aware), keeping whitespace
// and punctuation so the ADF shape and all lengths stay intact. A number survives only under one of
// the NUMBER_KEYS; every other number becomes 0. Booleans and null stay. Mention attrs.id/attrs.text,
// emails, IPs and free ticket prose are therefore masked by default — anything not explicitly
// allowed never reaches a committed fixture.

const ALLOWED_KEYS = new Set(["type", "version", "key", "level", "language", "colorName", "state", "layout", "created", "updated", "resolutiondate", "duedate", "timeZone"]);
const NUMBER_KEYS = new Set(["version", "level", "order", "startAt", "maxResults", "total", "hierarchyLevel"]);

/** @param {string} s */
function mask(s) {
	return s.replace(/\p{L}/gu, "x").replace(/\p{N}/gu, "0");
}

/** @param {any} value @param {string} key the object key that holds value; "" for the root and array items @returns {any} */
function scrubIn(value, key) {
	if (Array.isArray(value)) return value.map((v) => scrubIn(v, ""));
	if (value && typeof value === "object") {
		/** @type {Record<string, any>} */
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = scrubIn(v, k);
		return out;
	}
	if (typeof value === "string") return ALLOWED_KEYS.has(key) ? value : mask(value);
	if (typeof value === "number") return NUMBER_KEYS.has(key) ? value : 0;
	return value;
}

/** Scrub a recorded Jira issue (or any JSON value) for commit: @param {any} value @returns {any} */
export function scrub(value) {
	return scrubIn(value, "");
}
