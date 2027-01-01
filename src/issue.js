// @ts-check
// Pure rules for the Jira plugin: no SDK, no fetch, no clock, no storage.

/** The known %token% names, matched case-insensitively (design: "Fixed defaults"). */
const TOKENS = new Set(["key", "summary", "status", "statuscategory", "assignee", "priority", "issuetype", "reporter", "resolution", "fixversion"]);

/** The three sync levels in display order; the settings options and both config validators share this one owner (thymer-jira-ybr). */
export const LEVELS = ["minimal", "extended", "complete"];

/** The levels a query target may carry: "default" means the config's level at the start of a round (resolved by the round). */
export const QUERY_LEVELS = ["default", ...LEVELS];

/**
 * The level a typed word names: the level it is a non-empty prefix of, so "e" and "ext" both mean
 * extended. Every level starts with its own letter, so a prefix names at most one. Case-sensitive.
 * @param {string | undefined} word @param {string[]} [levels]
 * @returns {string | undefined}
 */
export const levelFromWord = (word, levels = LEVELS) => (word ? levels.find((l) => l.startsWith(word)) : undefined);

/** Every `%name%` occurrence of the template, in order, with duplicates removed. @param {string} template */
function occurrences(template) {
  /** @type {Map<string, string>} */ const seen = new Map();
  for (const m of String(template ?? "").matchAll(/%([A-Za-z]+)%/g)) {
    if (!seen.has(m[1].toLowerCase())) seen.set(m[1].toLowerCase(), m[0]);
  }
  return [...seen.values()];
}

/**
 * Strips scheme, path and trailing slash to a bare hostname. @param {string} site
 * @returns {string} the lower-cased host, or "" when there is none
 */
export function normalizeSite(site) {
  const s = String(site ?? "").trim();
  if (!s) return "";
  const urlish = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) ? s : `https://${s}`;
  try {
    return new URL(urlish).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * The one place a message loses the token before it reaches a status bar or an error.
 * An empty token would split between every character, so it passes through.
 * @param {string} text @param {string} [token]
 */
export const redact = (text, token) => (token ? String(text).split(token).join("***") : String(text ?? ""));

/**
 * The unknown `%...%` tokens of a template, as written, for the settings warning on save.
 * @param {string} template @returns {string[]}
 */
export function unknownTokens(template) {
  return occurrences(template).filter((token) => !TOKENS.has(token.slice(1, -1).toLowerCase()));
}

/**
 * One token value, or null when the token is unknown (it then renders as itself).
 * @param {any} issue @param {string} name lower-cased token name
 */
function tokenValue(issue, name) {
  const f = issue?.fields ?? {};
  switch (name) {
    case "key": return issue?.key ?? "";
    case "summary": return f.summary ?? "";
    case "status": return f.status?.name ?? "";
    case "statuscategory": return f.status?.statusCategory?.name ?? "";
    case "assignee": return f.assignee?.displayName ?? "";
    case "priority": return f.priority?.name ?? "";
    case "issuetype": return f.issuetype?.name ?? "";
    case "reporter": return f.reporter?.displayName ?? "";
    case "resolution": return f.resolution?.name ?? "";
    case "fixversion": return Array.isArray(f.fixVersions) ? f.fixVersions.map((/** @type {any} */ v) => v?.name ?? "").filter(Boolean).join(", ") : "";
    default: return null;
  }
}

/**
 * Fills a `%token%` template from an issue. Empty fields render as nothing; unknown
 * tokens render as themselves. @param {string} template @param {any} issue
 */
export function render(template, issue) {
  return String(template ?? "").replace(/%([A-Za-z]+)%/g, (whole, name) => tokenValue(issue, String(name).toLowerCase()) ?? whole);
}

/** The mark refresh.js appends to a line whose ticket is gone (F-fa7c83504a's twin lives in linkTitle). */
export const NOT_FOUND = " (not found)";

/** `render` with line breaks replaced by spaces: one line of link text. @param {any} issue @param {string} template */
export function linkTitle(issue, template) {
  const title = render(template, issue).replace(/[\r\n]+/g, " ");
  // A real summary can end in the not-found mark; a trailing zero-width space keeps such a
  // title distinguishable from one refresh.js has marked missing (F-fa7c83504a).
  return title.endsWith(NOT_FOUND) ? `${title}\u200b` : title;
}

/** The Jira field each token name maps to; anything absent from this table is not fetched. */
const TOKEN_FIELDS = new Map([["fixversion", "fixVersions"], ["statuscategory", "status"]]);

/** One Jira field a level shows: its id and its display name. @typedef {{ id: string, name: string }} Field */
/** The fields each level adds to the level below; the one config shape (kvl7.22). @typedef {Record<"minimal" | "extended" | "complete", Field[]>} LevelFieldSets */

/** The ids with their own place in a record: the title, the description part and the comments part. Every other id renders in the fields part. */
const SPECIAL_IDS = new Set(["summary", "description", "comment"]);

/** The shipped field sets; plugin.json custom.fields holds a copy a test keeps equal. @type {LevelFieldSets} */
export const DEFAULT_FIELDS = {
  minimal: [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }],
  extended: [{ id: "priority", name: "Priority" }, { id: "assignee", name: "Assignee" }, { id: "description", name: "Description" }],
  complete: [{ id: "comment", name: "Comments" }],
};

/**
 * The one owner of a level's effective field list: the additions of every level from minimal up to
 * `level`. An absent set means the defaults (a hand-built config); an unknown level reads as minimal.
 * @param {LevelFieldSets | undefined} fields @param {string} level @returns {Field[]}
 */
export function levelFields(fields, level) {
  const sets = fields ?? DEFAULT_FIELDS;
  return LEVELS.slice(0, Math.max(0, LEVELS.indexOf(level)) + 1).flatMap((l) => sets[/** @type {"minimal" | "extended" | "complete"} */ (l)] ?? []);
}

/**
 * The Jira field list to request for a level and template. `%key%` is excluded (Jira always
 * returns `issue.key`), unknown `%...%` tokens are ignored, every known token maps to its
 * field name, and `updated` is always included.
 * @param {string} level @param {string} template @param {LevelFieldSets} [fields]
 * @returns {string[]}
 */
export function fieldsFor(level, template, fields) {
  const out = [...new Set(levelFields(fields, level).map((f) => f.id))];
  for (const token of occurrences(template)) {
    const name = token.slice(1, -1).toLowerCase();
    if (!TOKENS.has(name) || name === "key") continue;
    const field = TOKEN_FIELDS.get(name) ?? name;
    if (!out.includes(field)) out.push(field);
  }
  if (!out.includes("updated")) out.push("updated");
  return out;
}

// ---------------------------------------------------------------- keys (task 4)

/** The one owner of the issue key shape (by7.9). */
const KEY = "[A-Z][A-Z0-9_]+-\\d+";
/** A bare issue key: not glued to a letter, digit, _ or - on either side. Not \p{L}: Japanese and Chinese text has no spaces. */
const KEY_RE = new RegExp(`(?<![\\p{Ll}\\p{Lu}0-9_-])(${KEY})(?![\\p{Ll}\\p{Lu}0-9_-])`, "gu");
/** The key of a `/browse/<KEY>` path, nothing else. */
const BROWSE_RE = new RegExp(`^/browse/(${KEY})$`);
const WHOLE_KEY_RE = new RegExp(`^${KEY}$`);
/** A URL written as plain text: a key inside it belongs to that URL, never to the configured site (jjq0). shortcut: a scheme-less `host/browse/KEY` still matches as a bare key; widen this when such text shows up. */
const TEXT_URL_RE = /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/\S+/gi; // the lookbehind keeps a long word linear: one start per run

/** True for a string that is one whole issue key, so it is safe inside JQL and a browse URL. @param {unknown} k */
export const isIssueKey = (k) => typeof k === "string" && WHOLE_KEY_RE.test(k);

/**
 * The issue URL of one segment: the bare key of `https://<site>/browse/<KEY>` when the
 * link points at the configured site (query and fragment allowed), else none. An empty
 * site skips every URL match.
 * @param {unknown} link @param {string} site
 */
function urlKey(link, site) {
  const want = normalizeSite(site);
  if (!want || typeof link !== "string") return [];
  /** @type {URL} */ let url;
  try { url = new URL(link); } catch { return []; }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== want) return [];
  const m = BROWSE_RE.exec(url.pathname);
  return m ? [{ key: m[1], start: 0, end: 0 }] : [];
}

/**
 * Every issue key of one segment: bare keys with their offsets (`end` exclusive) in a
 * `text` segment, the URL's key at `[0, 0]` in a `link` or `linkobj` segment.
 * @param {{ type?: string, text?: unknown }} segment @param {string} site
 * @returns {Array<{ key: string, start: number, end: number }>}
 */
export function keysOf(segment, site) {
  const seg = segment ?? {};
  if (seg.type === "linkobj") return urlKey(seg.text && typeof seg.text === "object" ? /** @type {any} */ (seg.text).link : null, site);
  if (seg.type === "link") return urlKey(typeof seg.text === "string" ? seg.text : null, site);
  if (seg.type !== "text" || typeof seg.text !== "string") return [];
  /** @type {Array<{ key: string, start: number, end: number }>} */ const out = [];
  const urls = [...seg.text.matchAll(TEXT_URL_RE)].map((u) => [/** @type {number} */ (u.index), /** @type {number} */ (u.index) + u[0].length]);
  for (const m of seg.text.matchAll(KEY_RE)) if (!urls.some(([a, b]) => /** @type {number} */ (m.index) >= a && /** @type {number} */ (m.index) < b)) out.push({ key: /** @type {string} */ (m[1]), start: /** @type {number} */ (m.index), end: /** @type {number} */ (m.index) + m[1].length });
  return out;
}

/**
 * Epoch ms of a Jira timestamp, NaN when there is none. Jira writes the offset as +hhmm, which
 * ECMAScript does not define; the colon makes it +hh:mm for every engine (amb). @param {unknown} s
 */
export const parseJiraTime = (s) => Date.parse(String(s ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));

/**
 * One Intl.DateTimeFormat per time zone, made on first use. Building a formatter costs far more
 * than using one, and a list of comments formats every comment in the same zone.
 * @type {Map<string, Intl.DateTimeFormat>}
 */
const jqlFormatters = new Map();

/**
 * The JQL time format: "YYYY-MM-DD HH:mm" in `timeZone`, hour cycle 23 so midnight renders
 * as 00. An unusable zone falls back to UTC instead of throwing mid-query.
 * @param {number} epochMs @param {string} [timeZone]
 */
export function formatJqlTime(epochMs, timeZone = "UTC") {
  /** @param {string} tz */
  const partsOf = (tz) => {
    let fmt = jqlFormatters.get(tz);
    if (!fmt) {
      // An unusable zone throws here, before it is stored, so the UTC fallback is never cached.
      fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      jqlFormatters.set(tz, fmt);
    }
    /** @type {Record<string, string>} */ const p = {};
    for (const part of fmt.formatToParts(new Date(epochMs))) p[part.type] = part.value;
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  };
  try {
    return partsOf(timeZone);
  } catch {
    return partsOf("UTC");
  }
}

/**
 * Adds the `updated >= "..."` restriction a JQL needs on instances that reject unbounded
 * queries, preserving any trailing ORDER BY clause that sits outside quoted strings; a given
 * `order` replaces that clause. A null `since` leaves the query untouched.
 * @param {string} jql @param {string | null} since @param {string} [order] e.g. "ORDER BY updated ASC"
 */
export function withUpdatedFilter(jql, since, order) {
  if (since == null || since === "") return jql;
  const q = String(jql ?? "");
  /** Index of the trailing ORDER BY outside quotes, -1 when there is none. */
  let inQuote = null;
  let cut = -1;
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (inQuote) {
      if (c === "\\") { i++; continue; } // an escaped character inside quotes never closes them (F-880506708a)
      if (c === inQuote) inQuote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      inQuote = c;
      continue;
    }
    // Any whitespace run between "order" and "by", not one fixed space (F-880506708a); a closing parenthesis or quote also ends the body (22s.17).
    if (cut < 0 && (i === 0 || /[\s)"']/.test(/** @type {string} */ (q[i - 1]))) && /^order\s+by(?!\w)/i.test(q.slice(i))) cut = i;
  }
  const body = (cut < 0 ? q : q.slice(0, cut)).trim();
  const suffix = order ? ` ${order}` : cut < 0 ? "" : ` ${q.slice(cut)}`;
  const filter = `updated >= "${since}"`;
  return body ? `(${body}) AND ${filter}${suffix}` : `${filter}${suffix}`;
}

// ---------------------------------------------------------------- owned values and plan (task 5)

/** Sorts object keys at every depth so equal structures hash alike whatever order they arrived in. @param {any} v @returns {any} */
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    /** @type {Record<string, any>} */ const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

/** 32-bit FNV-1a over the UTF-8 bytes, as 8-char lowercase hex. @param {string} text */
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** A string or "": missing names and strings hash as empty, never as undefined. @param {unknown} v */
const str = (v) => (typeof v === "string" ? v : "");

/** Raise it when the converter writes other Markdown for a stored ticket. 2: native tables (h5tq). 3: expand titles, task states, emoji names (nv28). */
const CONVERTER = 3;

/** The id of an effective field list and the converter: it changes when a field is added, dropped, renamed or moved, so a stamp that holds it goes stale then (kvl7.22). @param {Field[]} list */
const setIdOf = (list) => fnv1a(JSON.stringify(canonical([CONVERTER, list])));

/**
 * One field value as one line of text: a string (escaped, since a Jira user writes it), number, boolean or date string; an object by
 * its displayName, name, value, key, filename, votes or watchCount, a progress percent with a % sign (else its total),
 * a time-tracking object's parts, a worklog's total; a cascading child after " > ", an issue link as its type side and key;
 * an array joined with ", "; an ADF document through toMarkdown;
 * null or missing as "". Line breaks fold to spaces, so a value never breaks the "Name: value" line.
 * In a table cell (`cell`) an ADF document follows the cell rule instead, cellText.
 * @param {unknown} value @param {boolean} [cell] @returns {string}
 */
export function fieldText(value, cell = false) {
  /** @param {unknown} v @returns {string} */
  const text = (v) => {
    if (v == null) return "";
    if (typeof v === "string") return escapeMd(v);
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (Array.isArray(v)) return v.map(text).filter(Boolean).join(", ");
    const o = /** @type {any} */ (v);
    if (Array.isArray(o.content)) return cell ? cellText(o, 0) : toMarkdown(o, false); // a table needs lines of its own
    const link = o.outwardIssue ?? o.inwardIssue; // an issue link: its type's side, then the key of the issue on that side
    if (o.type && link) return [text(o.outwardIssue ? o.type.outward : o.type.inward), text(link.key)].filter(Boolean).join(" ");
    // Each later source fills in only when the ones before it are empty, so no shape that shows a value today changes.
    const head = text(o.displayName ?? o.name ?? o.value ?? o.key ?? o.filename ?? o.votes ?? o.watchCount)
      || (o.percent != null ? `${text(o.percent)}%` : "")
      || timeText(o)
      || text(o.total);
    return o.child ? [head, text(o.child)].filter(Boolean).join(" > ") : head; // a cascading select: parent > child
  };
  /** The parts of a time-tracking object that exist, spent then left then estimated (3p4x). @param {any} o */
  const timeText = (o) => [[o.timeSpent, "spent"], [o.remainingEstimate, "left"], [o.originalEstimate, "estimated"]]
    .map(([v, word]) => [text(v), word])
    .filter(([s]) => s)
    .map(([s, word]) => `${s} ${word}`)
    .join(", ");
  return text(value).replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/**
 * The fields part of a ticket record: one "Name: value" line per field of the list that has no place of
 * its own, in list order, lines apart by a blank line so each becomes one line of the record.
 * @param {Field[]} list @param {any} issue
 */
export const fieldsMd = (list, issue) => list.filter((f) => !SPECIAL_IDS.has(f.id)).map((f) => lineSafe(`${fieldText(f.name)}: ${fieldText(issue?.fields?.[f.id])}`)).join("\n\n");

/** Does the converter write this node otherwise than an earlier version did? @param {any} n */
const isNewForm = (n) => ["table", "expand", "nestedExpand", "taskItem"].includes(n?.type) || (n?.type === "emoji" && !n.attrs?.text);

/** The hash of one body part. Only a part with a node of a new form holds the converter version, so other bodies are not rewritten. @param {any} value @param {any[]} docs */
const partHash = (value, docs) => fnv1a(JSON.stringify(canonical(docs.some((d) => holds(d, isNewForm)) ? [CONVERTER, value] : value)));

/**
 * The title one level owns on a record, plus the 8-char hash of the normalized owned values.
 * Every owned value must sit in the hash or a change to it would be skipped forever: the summary,
 * the [id, name, text] of every other field of `list`, and the raw description and comments when
 * the list holds them (the structured ones keep null and [] instead of ""). `list` is the level's
 * effective list (levelFields); it defaults to the shipped one.
 * `parts` hashes the two body parts a record keeps apart — the description and the comments with
 * their omitted total — and `stamp` is the one stored string: the full hash, the two part hashes,
 * the level and the setId of `list`, space-joined with empty slots kept. The full hash decides a
 * skip; a part hash decides which body part a changed ticket rewrites (c3u); the level and the
 * setId decide staleness (stale()). readStamp below is the one reader of the format.
 * @param {string} level @param {any} issue @param {Field[]} [list]
 * @returns {{ hash: string, parts: { description?: string, comments?: string }, stamp: string, summary: string }}
 */
export function owned(level, issue, list = levelFields(undefined, level)) {
  const f = issue?.fields ?? {};
  const has = (/** @type {string} */ id) => list.some((x) => x.id === id);
  const summary = str(f.summary);
  /** @type {Record<string, any>} */ const hashed = { summary, fields: list.filter((x) => !SPECIAL_IDS.has(x.id)).map((x) => [x.id, x.name, fieldText(f[x.id])]) };
  /** @type {{ description?: string, comments?: string }} */ const parts = {};
  if (has("description")) {
    const description = f.description ?? null;
    hashed.description = description;
    parts.description = partHash(description, [description]);
  }
  if (has("comment")) {
    const comments = Array.isArray(f.comment?.comments) ? f.comment.comments : null;
    /** @type {Record<string, any>} */ const commentPart = { comments };
    // Only a list still short of its total: a deletion past the newest 100 changes the omission line alone (781).
    if (comments && f.comment.total > comments.length) commentPart.commentTotal = f.comment.total;
    Object.assign(hashed, commentPart);
    parts.comments = partHash(commentPart, (comments ?? []).map((/** @type {any} */ c) => c?.body));
  }
  const hash = fnv1a(JSON.stringify(canonical(hashed)));
  return { hash, parts, stamp: [hash, parts.description ?? "", parts.comments ?? "", level, setIdOf(list)].join(" "), summary };
}

/**
 * The one reader of the stored stamp owned() writes: the full hash, the part hashes by position (an
 * empty slot is a part the list does not own), the level and the setId. A row of an older format has no
 * level, so stale() is true for it.
 * @param {unknown} text @returns {{ hash: string, parts: { description?: string, comments?: string }, level?: "minimal" | "extended" | "complete", setId: string }}
 */
export function readStamp(text) {
  const [hash = "", description = "", comments = "", level = "", setId = ""] = typeof text === "string" ? text.split(" ") : [];
  /** @type {{ description?: string, comments?: string }} */ const parts = {};
  if (description) parts.description = description;
  if (comments) parts.comments = comments;
  return { hash, parts, level: /** @type {"minimal" | "extended" | "complete" | undefined} */ (LEVELS.includes(level) ? level : undefined), setId };
}

/**
 * The one stale rule: a stored row must be fetched again when it has no level (an old format), when it
 * holds a lower level than `level` asks for, or when the effective list at its own level changed since
 * it was written. A higher level than asked is not stale, so a ticket never drops down (F22-3).
 * @param {{ level?: string, setId?: string } | undefined} row @param {string} level @param {LevelFieldSets} [fields]
 */
export function stale(row, level, fields) {
  if (!row?.level) return true;
  return LEVELS.indexOf(row.level) < LEVELS.indexOf(level) || row.setId !== setIdOf(levelFields(fields, row.level));
}

/**
 * The level a query syncs at: its own, or the config level (read by the caller at the start of
 * the round) when the query says "default". The one owner of that rule.
 * @param {{ level: string }} target @param {{ level: string }} config @returns {string}
 */
export function resolveLevel(target, config) {
  return target.level === "default" ? config.level : target.level;
}

/**
 * The one level rule for the embedded ticket card under a link line: minimal shows the link line only.
 * @param {string} level @returns {boolean}
 */
export function showsCard(level) {
  return level !== "minimal";
}

/**
 * The one builder of a Target and its defaults. A missing id is `target-${i}`, so it stays the
 * same across reads (kvl7.30).
 * @param {any} t @param {number} i @returns {import("../plugin.js").Target}
 */
export function makeTarget(t, i) {
  return {
    id: typeof t.id === "string" && t.id ? t.id : `target-${i}`,
    jql: typeof t.jql === "string" ? t.jql : "",
    level: QUERY_LEVELS.includes(t.level) ? t.level : "default",
    note: typeof t.note === "string" ? t.note : "",
    form: t.form === "table" ? "table" : "list",
  };
}

/**
 * The highest of some levels by LEVELS order: the one owner of "highest level". A value outside
 * LEVELS (undefined included) is ignored; no level at all gives "minimal".
 * @param {Array<string | undefined>} levels @returns {"minimal" | "extended" | "complete"}
 */
export function highestLevel(levels) {
  return /** @type {"minimal" | "extended" | "complete"} */ (LEVELS[Math.max(0, ...levels.map((l) => LEVELS.indexOf(/** @type {string} */ (l))))]);
}

/** One plan entry per fetched issue: skip, update or create; `redo` names the body parts to rewrite. */
/** @typedef {{ key: string, action: "create" | "update" | "skip", issue: any, owned: ReturnType<typeof owned>, redo: { description: boolean, comments: boolean } }} PlanEntry */

/**
 * Compares every returned issue with the stored row of its key. A part is redone when its hash in
 * the row and in the level differ: it changed, is new, or left the level: the part is emptied. An
 * old row has no part hash, so it redoes every part the level holds (c3u). A row is
 * skipped only when its hash matches and it is not stale (an old format gets its stamp rewritten).
 * @param {any[]} issues
 * @param {Array<{ key: string, hash: string, parts?: { description?: string, comments?: string }, level?: string, setId?: string }>} rows @param {string} level @param {LevelFieldSets} [fields]
 * @returns {PlanEntry[]}
 */
export function plan(issues, rows, level, fields) {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  /** @type {PlanEntry[]} */ const out = [];
  for (const issue of issues) {
    const row = byKey.get(issue.key);
    const own = owned(level, issue, levelFields(fields, level));
    /** @param {"description" | "comments"} p */
    const redoPart = (p) => row?.parts?.[p] !== own.parts[p];
    const redo = { description: redoPart("description"), comments: redoPart("comments") };
    if (!row) out.push({ key: issue.key, action: "create", issue, owned: own, redo });
    else out.push({ key: issue.key, action: row.hash === own.hash && !stale(row, level, fields) ? "skip" : "update", issue, owned: own, redo });
  }
  return out;
}

/**
 * The one owner of the linkobj URL shape P0.8 recorded: `https://<site>/browse/<KEY>`.
 * @param {string} site @param {string} key
 */
export function browseUrl(site, key) {
  return `https://${normalizeSite(site)}/browse/${key}`;
}

/**
 * The segments of one result line of a query note: the Jira link, and nothing else (the embed
 * is a child line, never a segment).
 * @param {{ title: string, url: string }} o
 */
export const resultSegments = ({ title, url }) => [{ type: "linkobj", text: { link: url, title } }];

/** One input or output segment of linkify; the SDK accepts these plain objects (P0.8). */
/** @typedef {{ type: string, text: any }} Seg */

/** The `[title](` that ends a text segment; the title may hold bracket pairs, one level deep. */
const COPIED_RE = /\[((?:[^[\]]|\[[^[\]]*\])*)\]\($/;

/**
 * Thymer pastes a copied link as broken Markdown: `[title](` ends a text segment, and the next
 * segment is a link whose text is `URL)` plus whatever followed (ahz0). Each such pair becomes a
 * `link` segment of the bare URL when the URL is an issue of the site, the title holds that key and
 * `has` accepts it. Everything else passes through.
 * @param {Seg[]} segments @param {string} site @param {(key: string) => boolean} [has]
 */
export function copiedLinks(segments, site, has = () => true) {
  const out = [...segments];
  for (let i = 0; i + 1 < out.length; i++) {
    const { type, text } = out[i];
    const next = out[i + 1];
    if (type !== "text" || typeof text !== "string" || next.type !== "link" || typeof next.text !== "string") continue;
    const open = COPIED_RE.exec(text);
    const close = next.text.indexOf(")");
    if (!open || close < 0) continue;
    const url = next.text.slice(0, close);
    const [m] = urlKey(url, site);
    if (!m || !keysOf({ type: "text", text: open[1] }, site).some((k) => k.key === m.key) || !has(m.key)) continue;
    const head = open.index ? [{ type: "text", text: text.slice(0, open.index) }] : [];
    let rest = next.text.slice(close + 1);
    let used = 2;
    const after = out[i + 2];
    if (rest && after?.type === "text" && typeof after.text === "string") {
      rest += after.text;
      used = 3;
    }
    out.splice(i, used, ...head, { type: "link", text: url }, ...(rest ? [{ type: "text", text: rest }] : []));
    i += head.length; // the next turn starts at the rest: it can open the next copied link
  }
  return out;
}

/**
 * The paste conversion, pure: a resolved `link` segment becomes one whole linkobj, every
 * resolved span of a `text` segment splits into non-empty `[prefix, linkobj, suffix]`
 * pieces, and everything else — unresolved keys, linkobjs, other segment types — passes
 * through untouched. `converted` maps each converted key to its rendered title.
 * @param {Seg[]} segments @param {string} site @param {string} template @param {Map<string, any>} issues
 */
export function linkify(segments, site, template, issues) {
  /** @type {Seg[]} */ const out = [];
  /** @type {Map<string, string>} */ const converted = new Map();
  /** @param {string} key */
  const pushLink = (key) => {
    const title = linkTitle(issues.get(key), template);
    out.push({ type: "linkobj", text: { link: browseUrl(site, key), title } });
    converted.set(key, title);
  };
  for (const seg of copiedLinks(segments, site, (key) => issues.has(key))) {
    if (seg.type === "link") {
      const [m] = keysOf(seg, site);
      const issue = m ? issues.get(m.key) : undefined;
      if (!m || !issue) {
        out.push(seg);
        continue;
      }
      pushLink(m.key);
      continue;
    }
    if (seg.type !== "text" || typeof seg.text !== "string") {
      out.push(seg);
      continue;
    }
    const matches = keysOf(seg, site).filter((m) => issues.has(m.key)); // unresolved spans stay text
    if (!matches.length) {
      out.push(seg);
      continue;
    }
    let pos = 0;
    for (const m of matches) {
      if (m.start > pos) out.push({ type: "text", text: seg.text.slice(pos, m.start) });
      pushLink(m.key);
      pos = m.end;
    }
    if (pos < seg.text.length) out.push({ type: "text", text: seg.text.slice(pos) });
  }
  return { segments: out, converted };
}
// ---------------------------------------------------------------- ADF-to-Markdown (task 6)

/** The size cap for one converted description or comment note, suffix included. */
const MD_CAP = 10_000;
/** Deeper ADF renders as a pointer; Jira's own editor nests far less. */
const MAX_DEPTH = 30;
/** The importer keeps this many rows of a table, the header included. */
export const TABLE_ROWS = 200;
const TRUNCATED_NOTE = "… [truncated, see Jira]";
const OMITTED_ROOM = 80; // the omission line and its blank line fit inside the cap
/** Markdown-control punctuation escaped once, in the text handler only. */
const ESCAPE_RE = /[\\`*_[\]<>#|~]/g;
/** A trailing ! is escaped too: the next node may open with the [ of a link, which would make an image. @param {string} s */
const escapeMd = (s) => String(s ?? "").replace(ESCAPE_RE, "\\$&").replace(/!$/, "\\!");
/** Only http(s) destinations ever become links; every other scheme renders as plain text (S8). @param {unknown} u */
const isHttpUrl = (u) => /^https?:\/\//i.test(String(u ?? "").trim());
/**
 * Percent-encodes whitespace and the characters that would break a link target or a table row: < > ( ) |. Parens
 * are spelled out because encodeURIComponent keeps them; the rest go through it, so a tab is %09
 * and a non-ASCII space is its UTF-8 escape. @param {string} u
 */
const encodeTarget = (u) => String(u).trim().replace(/[\s<>()|]/g, /** @param {string} c */ (c) => (c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c)));

/** The code fence for one inline-code string: one backtick longer than its longest run, padded when the text touches an edge backtick. @param {string} raw */
function codeFence(raw) {
  let run = 0;
  for (const m of raw.matchAll(/`+/g)) run = Math.max(run, m[0].length);
  const fence = "`".repeat(run + 1);
  const pad = /^`|`$/.test(raw) ? " " : "";
  return fence + pad + raw + pad + fence;
}

/** Does this node pass `test`, or hold one that does? @param {any} n @param {(n: any) => boolean} test @returns {boolean} */
function holds(n, test) {
  return test(n) || (n?.content ?? []).some((/** @type {any} */ c) => holds(c, test));
}

/**
 * The children both walks render. An expand title and a task state sit in attrs, so they become
 * children here. A sign, not "[ ]": that would make a Thymer task among the user's own.
 * @param {any} node @returns {any[]}
 */
function childrenOf(node) {
  const content = node?.content ?? [];
  if (node?.type === "taskItem") return [{ type: "text", text: node.attrs?.state === "DONE" ? "☑ " : "☐ " }, ...content];
  if (node?.type !== "expand" && node?.type !== "nestedExpand") return content;
  const title = String(node.attrs?.title ?? "").replace(/\s+/g, " ").trim(); // bold markers do not span lines
  return title ? [{ type: "paragraph", content: [{ type: "text", text: title, marks: [{ type: "strong" }] }] }, ...content] : content;
}

/** Does this node hold any text descendant? The fallback rule turns on it. @param {any} n */
function hasText(n) {
  if (!n || typeof n !== "object") return false;
  if (n.type === "text") return true;
  return childrenOf(n).some(hasText);
}

/**
 * The one walk: a single recursive pass with no dependency and no intermediate tree. Every row
 * of the design's node table has a case; anything else falls back to its text children, or
 * `[see Jira]` when it holds none.
 * @param {any} node @param {number} [depth] nesting so far @param {boolean} [tables] false: a table is a pointer
 * @returns {string[]} blocks
 */
function renderNode(node, depth = 0, tables = true) {
  if (depth > MAX_DEPTH) return ["[see Jira]"]; // each level re-indents everything below it (k8p)
  const attrs = node?.attrs ?? {};
  switch (node?.type) {
    case "paragraph":
      return [blockText(node.content)];
    case "heading": {
      const level = Math.min(Math.max(Number(attrs.level) || 1, 1), 6);
      return ["#".repeat(level) + " " + blockText(node.content)];
    }
    case "rule":
      return ["---"];
    case "bulletList":
    case "orderedList": {
      // Every continuation line is indented by two, so a code block or a second paragraph stays
      // inside the entry instead of closing it (F-a1aa79ab65). Two, under "1. " too: the live
      // importer leaves a three-space fence outside the item and keeps the spaces in the code
      // (thymer-jira-kvt). Nesting
      // needs no depth of its own because the parent item indents these lines. Markdown
      // renumbers consecutive "1." items anyway.
      const pad = node.type === "orderedList" ? "1. " : "- ";
      /** @type {string[]} */ const out = [];
      for (const item of node.content ?? []) {
        if (item?.type !== "listItem") continue;
        // Physical lines: a block may itself be multi-line. No spread push: a huge code block would overflow the call stack (d7t).
        const lines = (item.content ?? []).map((/** @type {any} */ c) => renderNode(c, depth + 1, tables).join("\n")).join("\n").split("\n");
        // The importer pulls the next item into a fence on the marker line, so that line holds a
        // zero-width space instead (thymer-jira-kvt).
        if (lines[0] === "" && lines.length > 1) lines[0] = "\u200b";
        else if (lines[0].startsWith("```")) lines.unshift("\u200b");
        for (let i = 1; i < lines.length; i++) lines[i] = "  " + lines[i];
        out.push(pad + lines.join("\n"));
      }
      return [out.join("\n")];
    }
    case "codeBlock": {
      // The raw text, never escaped. CommonMark closes a fence on any line that is nothing but a
      // backtick run at least as long as the opener, so the wrapper out-fences the content: one
      // more than its longest pure fence line (thymer-jira-u84).
      /** @type {string[]} */ const raw = [];
      for (const t of node.content ?? []) if (t?.type === "text") raw.push(String(t.text ?? ""));
      const text = raw.join("");
      let len = 3;
      for (const line of text.split("\n")) {
        const run = closingRun(line, 0);
        if (run) len = Math.max(len, run + 1);
      }
      const fence = "`".repeat(len);
      // The info string keeps only word characters, + and -: anything else could close the
      // fence or start a new construct on the opening line (thymer-jira-sgj).
      const lang = typeof attrs.language === "string" ? attrs.language.replace(/[^\w+-]/g, "") : "";
      return [fence + lang + "\n" + text + "\n" + fence];
    }
    case "blockquote": {
      // Every line gets the marker, not just the first line of each multi-line block. A child that
      // holds code goes unmarked: the importer drops a fence behind ">" (thymer-jira-kvt).
      return [(node.content ?? []).flatMap((/** @type {any} */ child) => {
        const md = renderNode(child, depth + 1, tables).join("\n");
        return holds(child, (n) => n?.type === "codeBlock") ? [md] : md.split("\n").map((line) => `> ${line}`);
      }).join("\n")];
    }
    case "mention":
    case "emoji":
    case "status":
    case "date":
    case "inlineCard":
    case "blockCard":
      return [blockText([node])]; // the one rendering of every inline node lives in inlineText (thymer-jira-a85)
    case "table":
      return tables ? tableBlocks(node, depth) : ["[table: see Jira]"];
    case "media":
    case "mediaSingle":
      return ["[attachment: see Jira]"]; // once per mediaSingle: its children are never walked
    case "mediaGroup": {
      /** @type {string[]} */ const inner = [];
      for (const child of node.content ?? []) for (const b of renderNode(child, depth + 1, tables)) inner.push(b);
      return [inner.join("\n")];
    }
    default: {
      // A text node has no block rendering of its own, so renderNode would drop it silently:
      // convert the content inline instead, keeping items whose children are bare text visible
      // (thymer-jira-2d6).
      if (node?.type === "text") return [blockText([node])];
      const content = childrenOf(node);
      if (content.some((/** @type {any} */ c) => c?.type === "text")) return [blockText(content)];
      if (hasText(node)) {
        /** @type {string[]} */ const out = [];
        for (const child of content) for (const b of renderNode(child, depth + 1, tables)) out.push(b);
        return out;
      }
      return ["[see Jira]"];
    }
  }
}

/** The nodes that sit inside a text block, so a node that holds one is a text block. */
const INLINE = new Set(["text", "hardBreak", "mention", "emoji", "status", "date", "inlineCard"]);

/** The nodes that renderNode writes as bare syntax when they are empty. */
const BARE = new Set(["heading", "codeBlock", "rule"]);

/**
 * The text blocks of one node in a table cell, without block syntax: an empty BARE node gives none.
 * Any other node with nothing to walk into renders as renderNode writes it; media keeps its one pointer.
 * @param {any} node @param {number} depth @returns {string[]}
 */
function cellBlocks(node, depth) {
  const content = childrenOf(node);
  if (!content.length && BARE.has(node?.type)) return [];
  if (depth > MAX_DEPTH || !content.length || String(node.type).startsWith("media")) return renderNode(node, depth);
  if (content.some((/** @type {any} */ c) => INLINE.has(c?.type))) return [inlineText(content, 0, true)];
  return content.flatMap((/** @type {any} */ c) => cellBlocks(c, depth + 1));
}

/** One table cell as one line. @param {any} node @param {number} depth */
function cellText(node, depth) {
  const lines = (node?.content ?? []).flatMap((/** @type {any} */ c) => cellBlocks(c, depth + 1)).join("\n").split(/[\r\n]+/);
  return lineSafe(lines.filter((/** @type {string} */ l) => l.trim()).join(" / "));
}

/** The GFM text of `rows`, the first one as the header; a short row gets empty cells. @param {string[][]} rows @param {number} width */
function gfm(rows, width) {
  const line = (/** @type {string[]} */ cells) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
}

/**
 * A GFM table, its first row as the header because Thymer always shades row one. A spanned column
 * gets an empty cell, so the columns stay aligned. A note follows a table of more than TABLE_ROWS rows.
 * @param {any} node @param {number} depth @returns {string[]}
 */
function tableBlocks(node, depth) {
  const all = node.content ?? [];
  /** @type {number[]} per column, the rows a rowspan above still covers */ const covered = [];
  const rows = all.slice(0, TABLE_ROWS).map((/** @type {any} */ row) => {
    /** @type {string[]} */ const out = [];
    const pad = () => {
      if (covered[out.length] > 0) covered[out.length]--;
      out.push("");
    };
    for (const c of row?.content ?? []) {
      while (covered[out.length] > 0) pad();
      const span = (/** @type {unknown} */ n) => Math.min(Number(n) || 1, TABLE_ROWS); // a Jira value must not size a loop
      for (let i = 0, cols = span(c?.attrs?.colspan); i < cols; i++) {
        covered[out.length] = span(c?.attrs?.rowspan) - 1;
        out.push(i ? "" : cellText(c, depth));
      }
    }
    while (out.length < covered.length) pad();
    return out;
  });
  const width = covered.length;
  if (!width) return [];
  const table = gfm(rows, width);
  return all.length > TABLE_ROWS ? [table, TRUNCATED_NOTE] : [table];
}

/** The columns of a result table after its key column: every field of the level that fits a cell. @param {LevelFieldSets | undefined} fields @param {string} level */
export const tableColumns = (fields, level) => levelFields(fields, level).filter((f) => f.id !== "description" && f.id !== "comment");

/**
 * The id of a result table's content, built from its inputs: an unchanged table costs no fetch and no
 * render. shortcut: a renamed status or person shows once Jira changes `updated`, as in the ticket
 * records; upgrade when users miss such a rename.
 * @param {Field[]} columns @param {Array<[string, unknown]>} tickets each row's key and `updated`, in order @param {string} site
 */
export const tableSignature = (columns, tickets, site) => fnv1a(JSON.stringify(canonical([CONVERTER, normalizeSite(site), columns, tickets])));

/** The result table of a query as GFM: a key that links to the ticket, then one cell per column. @param {Field[]} columns @param {any[]} issues at most TABLE_ROWS - 1 @param {string} site */
export function resultTable(columns, issues, site) {
  const cell = (/** @type {unknown} */ v) => lineSafe(fieldText(v, true));
  const rows = issues.map((issue) => [`[${escapeMd(issue.key)}](${encodeTarget(browseUrl(site, issue.key))})`, ...columns.map((f) => cell(issue.fields?.[f.id]))]);
  return gfm([["Key", ...columns.map((f) => cell(f.name))], ...rows], columns.length + 1);
}

/**
 * The one style Thymer can show for a text node: its segments carry a single type, and nested
 * markers turn the text after them into the wrong style (0mo, measured live). Code wins, then a
 * link, bold and italic; strike has no segment type and shows as plain text. @param {any} n
 * @returns {string}
 */
function styleOf(n) {
  /** @type {any[]} */ const marks = Array.isArray(n.marks) ? n.marks : [];
  /** @param {string} t */ const has = (t) => marks.some((m) => m?.type === t);
  if (has("code")) return "code";
  const href = String(marks.find((m) => m?.type === "link")?.attrs?.href ?? "");
  if (has("link") && isHttpUrl(href)) return `link:${href}`; // any other scheme stays escaped text (thymer-jira-sgj)
  if (has("strong")) return "**";
  if (has("em")) return "_"; // Thymer reads "_" mid-word and next to "**"; "*" next to "**" merges both runs (0mo, measured live)
  return "";
}

/** One run of text in one style. @param {string} style from styleOf @param {string} raw the joined text of the run @param {boolean} cell in a table cell */
function styled(style, raw, cell) {
  // Unescaped inside code. The importer splits a table row at each pipe, and inside code it reads
  // 2k+1 backslashes before a pipe as k backslashes and the pipe.
  if (style === "code") return codeFence(cell ? raw.replace(/(\\*)\|/g, "$1$1\\|") : raw);
  const s = escapeMd(raw);
  if (style.startsWith("link:")) return `[${s}](${encodeTarget(style.slice(5))})`;
  // Leading and trailing whitespace sits outside the markers: "**Note: **" never parses as
  // emphasis under CommonMark, so edge spaces stay bare and whitespace-only text gets none
  // (F-a41201054d).
  const core = s.trim();
  if (!style || core === "") return s;
  return s.slice(0, s.length - s.trimStart().length) + style + core + style + s.slice(s.trimEnd().length);
}

/** The inline content of one paragraph: text, breaks, mentions, dates and cards. @param {any} content @returns {string} */
function inlineText(content, depth = 0, cell = false) {
  /** @type {string[]} */ const out = [];
  // Neighbouring text nodes of one style form one run, so two runs' markers never touch (0mo).
  /** @type {{ style: string, raw: string } | null} */ let run = null;
  const flush = () => { if (run) out.push(styled(run.style, run.raw, cell)); run = null; };
  for (const n of content ?? []) {
    if (n?.type === "text") {
      const style = styleOf(n);
      if (run && run.style === style) run.raw += String(n.text ?? "");
      else { flush(); run = { style, raw: String(n.text ?? "") }; }
      continue;
    }
    flush();
    switch (n?.type) {
      case "hardBreak": out.push("\n"); break;
      case "mention":
      case "emoji":
      case "status": out.push(escapeMd(n.attrs?.text || n.attrs?.shortName)); break; // only an emoji has a shortName
      case "date": {
        const d = new Date(Number(n.attrs?.timestamp));
        out.push(Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : "");
        break;
      }
      case "inlineCard":
      case "blockCard": {
        const url = String(n.attrs?.url ?? "");
        // Link text escaped, target scheme-checked and encoded: a card can never break out of
        // its Markdown construct (thymer-jira-sgj).
        out.push(url ? (isHttpUrl(url) ? `[${escapeMd(url)}](${encodeTarget(url)})` : escapeMd(url)) : "");
        break;
      }
      default: {
        // Any other node inline: its text children, or the pointer when it has none.
        if (depth > MAX_DEPTH) out.push("[see Jira]"); // the block walk's depth limit, for nested inline nodes too (k8p)
        else if (hasText(n)) out.push(inlineText(n.content, depth + 1, cell));
        else out.push("[see Jira]");
      }
    }
  }
  flush();
  return out.join("");
}

/**
 * Inline content standing as one block: no leading indent (4 spaces would start a code block),
 * and on every line a leading - + = or an ordered-list number is escaped, so the text can never
 * become a list, a setext heading or a thematic break. Lines after a hard break may keep up to 3
 * spaces. @param {any} content
 */
function blockText(content) {
  return lineSafe(inlineText(content));
}

/** The line-start rule of blockText: no line opens a list, a setext heading or a break. fieldsMd shares it. @param {string} s */
function lineSafe(s) {
  return s
    .replace(/^[ \t]+/, "")
    .replace(/^( {0,3})([-+=])/gm, "$1\\$2")
    .replace(/^( {0,3}\d{1,9})([.)])/gm, "$1\\$2");
}

/**
 * The one closing-fence rule (by7.32): the run length of a line that is nothing but a backtick
 * run indented 0-3 spaces past `indent` (CommonMark; a list-indented opener closes relative to its
 * own indent), else 0. @param {string} line @param {number} indent
 */
function closingRun(line, indent) {
  const m = /^( *)(`{3,})\s*$/.exec(line);
  return m && m[1].length >= indent && m[1].length - indent <= 3 ? m[2].length : 0;
}

/**
 * The backtick fence still open at the end of `md` — its run length and opening indent — or null
 * when none is. Only pure fence lines (nothing but the run) toggle state, so content that merely
 * starts a line with backticks inside an open block cannot flip the answer — the parity regex it
 * replaces could (thymer-jira-u84). A list-indented opener counts too, and capMarkdown must close
 * it at the same indent (F-a1aa79ab65). `at` is the offset where the opener line starts.
 * @param {string} md
 * @returns {{ len: number, indent: string, at: number } | null}
 */
function openFence(md) {
  /** @type {{ len: number, indent: string, at: number } | null} */ let open = null;
  let at = 0;
  for (const line of md.split("\n")) {
    const m = /^( *)(`{3,})/.exec(line); // an opening run may carry an info string (the language) and a list indent
    if (m && !open) open = { len: m[2].length, indent: m[1], at };
    else if (m && open && closingRun(line, open.indent.length) >= open.len) open = null; // only a pure run of at least the opening length closes
    at += line.length + 1;
  }
  return open;
}

/** Is the last line of `md` a table row? Only a table starts a line with a pipe: text escapes it. @param {string} md */
const endsInRow = (md) => md.slice(md.lastIndexOf("\n") + 1).startsWith("|");

/**
 * Cuts back to the last full table row within `max`, and before the table when no data row is left.
 * @param {string} full @param {number} max
 */
function fullRows(full, max) {
  const end = full[max] === "\n" ? max : Math.max(0, full.lastIndexOf("\n", max - 1));
  const lines = full.slice(0, end).replace(/\n+$/, "").split("\n");
  let first = lines.length;
  while (first > 0 && lines[first - 1].startsWith("|")) first--;
  if (lines.length - first < 3) lines.length = first; // a header and its delimiter alone say nothing
  return lines.join("\n").replace(/\n+$/, "");
}

/** Cuts an over-long conversion so fence, newline and suffix all fit within the cap. @param {string} full @param {number} [cap] */
function capMarkdown(full, cap = MD_CAP) {
  if (full.length <= cap) return full;
  const reserve = TRUNCATED_NOTE.length + 1; // the newline before the suffix
  // A cut can land between the two code units of an astral character: the lone high surrogate is dropped (F-f9e203c58f).
  const head = (/** @type {number} */ n) => full.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
  let cut = head(cap - reserve);
  const open = openFence(cut);
  if (open) {
    // Close an open fence with at least its own length and its opening indent, keeping the whole
    // output inside the cap. When even the opener does not fit beside its close (a fence near
    // the cap's size), cut at the block boundary before it and add no close (by7.18).
    const n = cap - reserve - open.len - open.indent.length - 1;
    cut = n >= open.at + open.indent.length + open.len ? head(n) + "\n" + open.indent + "`".repeat(open.len) : head(open.at).replace(/\n+$/, "");
  } else if (endsInRow(cut.replace(/\n+$/, ""))) {
    cut = fullRows(full, cap - reserve - 1); // one less: the blank line before the note
  }
  // A blank line ends a table before the note.
  return cut ? `${cut}${endsInRow(cut) ? "\n\n" : "\n"}${TRUNCATED_NOTE}` : TRUNCATED_NOTE;
}

/**
 * One ADF tree to Markdown in a single walk. Null or invalid input is the empty string; the
 * output never exceeds 10,000 characters including a closing code fence and the truncation
 * note. @param {any} adf @param {boolean} [tables] false: a table is a pointer
 */
export function toMarkdown(adf, tables = true) {
  if (!adf || typeof adf !== "object" || !Array.isArray(adf.content)) return "";
  /** @type {string[]} */ const blocks = [];
  for (const node of adf.content) for (const block of renderNode(node, 0, tables)) if (block !== "") blocks.push(block);
  return capMarkdown(blocks.join("\n\n"));
}

/**
 * One comment note's body: newest first, `### <author> — <YYYY-MM-DD HH:mm>` per comment in
 * `timeZone` ("Unknown" for a null author), `"No comments."` when empty. Conversion stops at
 * the 10,000-character budget; a single oversized comment is truncated within it.
 * Comments not shown, past the budget or past what was fetched, are counted in a last line (781).
 * @param {any} comments @param {string} [timeZone] @param {number} [total] the issue's comment count, when larger than the list
 */
export function formatComments(comments, timeZone = "UTC", total = 0) {
  const list = Array.isArray(comments) ? [...comments].sort((a, b) => (parseJiraTime(b?.created) || 0) - (parseJiraTime(a?.created) || 0)) : [];
  if (!list.length) return "No comments.";
  /** @type {string[]} */ const parts = [];
  let len = 0;
  for (const c of list) {
    // The name lands in a heading line: fold breaks to spaces and escape control punctuation so
    // no Jira string can break out of the construct (thymer-jira-sgj).
    const author = typeof c?.author?.displayName === "string" && c.author.displayName ? escapeMd(c.author.displayName.replace(/[\r\n]+/g, " ")) : "Unknown";
    const when = formatJqlTime(parseJiraTime(c?.created) || 0, timeZone);
    const entry = `### ${author} — ${when}\n\n${toMarkdown(c?.body)}`;
    if (len + entry.length > MD_CAP) {
      if (!parts.length) parts.push(capMarkdown(entry)); // one oversized comment: truncate within the cap
      break; // the budget is spent: older comments are not converted
    }
    parts.push(entry);
    len += entry.length + 2; // the "\n\n" between entries
  }
  const all = Math.max(total, list.length);
  if (parts.length === all) return parts.join("\n\n");
  while (parts.length > 1 && parts.join("\n\n").length + OMITTED_ROOM > MD_CAP) parts.pop();
  const shown = capMarkdown(parts.join("\n\n"), MD_CAP - OMITTED_ROOM);
  const omitted = all - parts.length; // at least 1: parts only shrank since the full list returned above
  return `${shown}\n\n_${omitted} older comment${omitted === 1 ? " is" : "s are"} not shown; see Jira._`;
}
