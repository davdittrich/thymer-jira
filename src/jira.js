// @ts-check
// The Jira Cloud gateway client: Bearer auth, cloud ID lookup, GET /search/jql paging,
// pacing, timeouts and one retry. Node-testable by design: no localStorage import, the
// fetch, the clock and the sleep are injected. Transport adapted from
// ../thymer-todo/src/vikunja.js:393-471; search uses GET with query parameters because
// Atlassian answers POST /search/jql with 403 "XSRF check failed" for every full browser
// User-Agent (docs/probe-results.md, 2026-12-15 amendment).

import { normalizeSite, redact } from "./issue.js";

/** The shortest gap between two gateway requests. */
export const MIN_GAP_MS = 100;
/** A request that does not answer within this is a network error. */
export const TIMEOUT_MS = 15_000;
/** A Retry-After never waits longer than this. */
export const RETRY_AFTER_CAP_MS = 600_000;
/** The shortest wait a rate or server failure holds the gateway for. */
export const COOLDOWN_FLOOR_MS = 60_000;

/**
 * The shared wait a rate/server failure demands: Retry-After honoured when present, clamped to
 * the 60 s floor and the 600 s cap (thymer-jira-abw). The shared pace, failGlobal and the paste
 * path read this one owner, so the waits can never drift apart (thymer-jira-by7.12).
 * @param {{ retryAfterMs?: number }} e a JiraError or anything without Retry-After
 */
export function cooldownMs(e) {
  return Math.min(Math.max(e.retryAfterMs ?? COOLDOWN_FLOOR_MS, COOLDOWN_FLOOR_MS), RETRY_AFTER_CAP_MS);
}

const GATEWAY_ORIGIN = "https://api.atlassian.com";
const PAGE_SIZE = 100; // P0.3: the server caps a page at 100 issues, so request 100
const JITTER_MAX_MS = 2_000;

/** @typedef {"auth" | "bad-request" | "cancelled" | "cloud-id" | "forbidden" | "invalid-reply" | "missing" | "network" | "rate" | "server"} Kind */

/**
 * The narrow slice of fetch the client uses, so tests can stub it. Production injects
 * `globalThis.fetch`; everything else (`now`, `sleep`) defaults to the real one.
 * @typedef {(url: string, init: { method: string; headers: Record<string, string>; redirect: "error"; signal: AbortSignal }) =>
 *   Promise<{ ok: boolean; status: number; url?: string; redirected?: boolean; text: () => Promise<string>; headers: { get: (name: string) => string | null } }>} FetchLike
 */

/** A gateway failure. `kind` is the one class a caller branches on; `message` is redacted. */
export class JiraError extends Error {
  /**
   * @param {Kind} kind
   * @param {string} message must already be redacted; construct it through the client's fail()
   * @param {{ status?: number, retryAfterMs?: number }} [extra]
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = "JiraError";
    /** @type {Kind} */ this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
  }
}

/** True for the failure a cleared token or an unload raises: the caller stays silent. @param {unknown} e */
export const isCancelled = (e) => e instanceof JiraError && e.kind === "cancelled";

/** @typedef {{ cloudId: string, cancelled: () => boolean, me: () => Promise<any>, fields: () => Promise<Array<{ id: string, name: string }>>, search: (jql: string, fields: string[], opts?: { max?: number, known?: (issue: any) => any }) => AsyncGenerator<any> }} Client */
/**
 * The shared pacing state: the time of the last scheduled request and the queue tail.
 * Clients given the same object serialize against each other, so concurrent pastes and
 * refresh stay one request at a time, MIN_GAP_MS apart (thymer-jira-o8i).
 * `until` is the end of a wait the gateway demanded: no gateway request of the same site and token
 * (`untilFor`) leaves before it (thymer-jira-by7.12, g6f).
 * @typedef {{ at: number, tail: Promise<unknown>, until?: number, untilFor?: string }} Pace
 */
/**
 * @typedef {object} ConnectOptions
 * @property {string} site the Jira site, with or without scheme (`<site>.atlassian.net`)
 * @property {string} token the personal API token; never leaves this module except as Bearer
 * @property {string} [cloudId] skips the tenant_info lookup when known
 * @property {() => boolean} [cancelled] a live stop signal (a cleared token, an unload): once true, every send throws JiraError("cancelled") at dispatch and drops a reply that lands after it (F-d359c20615, thymer-jira-by7.7)
 * @property {FetchLike} [fetch]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {Pace} [pace] shared queue; defaults to a private one for this client
 */

/** @param {number} ms */
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Opens a client for one site. Resolves the cloud ID first when none was given, so a bad
 * token or an unreachable site fails here as `cloud-id` and settings can ask for a paste.
 * @param {ConnectOptions} o
 * @returns {Promise<Client>}
 */
export async function connect(o) {
  const token = o.token;
  const doFetch = o.fetch ?? /** @type {FetchLike} */ (globalThis.fetch);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const host = normalizeSite(o.site);

  /** The one place a message becomes an error: redacted, always. @param {Kind} kind @param {string} text @param {{ status?: number, retryAfterMs?: number }} [extra] */
  const fail = (kind, text, extra) => new JiraError(kind, redact(text, token), extra);

  // One request at a time, MIN_GAP_MS apart, retries included; a shared pace object puts
  // every client that receives it into this one queue (thymer-jira-o8i).
  const pace = o.pace ?? { at: -Infinity, tail: /** @type {Promise<unknown>} */ (Promise.resolve()) };
  /** The site and token a demanded wait belongs to: a 429 under one never holds a client with another (g6f). */
  const who = `${host}\n${token}`;

  /**
   * One attempt: waits for the pace, sends, checks the origin, parses. Throws JiraError.
   * @param {string} url @param {string} origin the only origin this call accepts
   * @param {boolean} auth send the Bearer header?
   */
  async function send(url, origin, auth) {
    // Messages name the path only: the query carries the JQL and the gateway prefix the cloud ID, and both reach the status bar (lqh).
    const where = url.split("?")[0].replace(/^https:\/\/api\.atlassian\.com\/ex\/jira\/[^/]+/, "");
    const at = Math.max(now(), pace.at + MIN_GAP_MS);
    pace.at = at;
    if (at > now()) await sleep(at - now());
    pace.at = Math.max(pace.at, now()); // a late timer pushes the next slot
    // Checked at dispatch, after the pacing wait: a token cleared during the wait sends nothing (thymer-jira-by7.7).
    if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled before the request`); // never reaches fetch and is never retried (F-d359c20615)

    /** @type {{ ok: boolean, status: number, url?: string, redirected?: boolean, text: () => Promise<string>, headers: { get: (name: string) => string | null } }} */
    let res;
    let text = "";
    const ctrl = new AbortController();
    // Cleared when the answer is read, so a finished request leaves no timer behind.
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    // A token cleared while the request runs aborts it, so the shared queue does not wait out the timeout (g6f).
    const watch = o.cancelled ? setInterval(() => { if (o.cancelled?.()) ctrl.abort(); }, 250) : undefined;
    try {
      res = await doFetch(url, {
        method: "GET",
        headers: auth ? { accept: "application/json", authorization: `Bearer ${token}` } : { accept: "application/json" },
        redirect: "error",
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (e) {
      if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled while the request ran`); // the watch above aborted it (g6f)
      const name = /** @type {any} */ (e)?.name;
      if (name === "TimeoutError" || name === "AbortError") throw fail("network", `GET ${where}: timeout after ${TIMEOUT_MS} ms`);
      throw fail("network", `GET ${where}: ${e instanceof TypeError ? e.message : "request failed"}`);
    } finally {
      clearTimeout(timer);
      clearInterval(watch);
    }
    /** The Retry-After as milliseconds — seconds or HTTP-date, capped — or undefined when absent or junk. */
    const retryAfterOf = () => {
      const after = res.headers.get("retry-after");
      if (after === null) return undefined;
      const ms = /^\d+$/.test(after.trim()) ? Number(after.trim()) * 1000 : Date.parse(after) - now();
      return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS) : undefined;
    };
    // A reply that lands after the token was cleared is dropped, never handed to a writer (thymer-jira-by7.7).
    // It keeps its status and Retry-After, so get() still sets the pace hold a 429 or 5xx demands (by7.33).
    if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled while the request ran`, res.ok ? undefined : { status: res.status, retryAfterMs: retryAfterOf() });

    if (res.redirected || (res.url && new URL(res.url).origin !== origin)) throw fail("network", `GET ${where}: the answer came from another origin`);

    /** @type {any} */ let data = null;
    let parsed = true;
    if (text) {
      try { data = JSON.parse(text); } catch { parsed = false; }
    }
    if (!parsed && res.ok) throw fail("invalid-reply", `GET ${where}: the answer is not JSON`);
    if (res.ok) return data;

    const s = res.status;
    // Jira v3 names the reason in errorMessages and errors, the gateway in message (lqh).
    const reasons = typeof data?.message === "string" ? [data.message] : [...(Array.isArray(data?.errorMessages) ? data.errorMessages : []), ...Object.values(data?.errors ?? {})].filter((m) => typeof m === "string");
    const detail = reasons.length ? `: ${redact(reasons.join("; "), token).slice(0, 200)}` : ""; // redact, then cut: a cut token no longer matches (thymer-jira-by7.8)
    if (s === 429) {
      // immediate throw: refresh.js applies the shared cooldown from retryAfterMs
      throw fail("rate", `GET ${where}: HTTP 429${detail}`, { status: s, retryAfterMs: retryAfterOf() });
    }
    // Only a rejected request is a per-key miss: an unknown status (405, 410, 422) must not mark every link (qsa); 413/414 bisect.
    const kind = /** @type {Kind} */ (s === 400 || s === 413 || s === 414 ? "bad-request" : s === 401 ? "auth" : s === 403 ? "forbidden" : s === 404 ? "missing" : s >= 500 ? "server" : "invalid-reply");
    // A server that names a wait wins over the jitter retry: it reaches refresh.js as the shared cooldown (F-13fcd90a34).
    throw fail(kind, `GET ${where}: HTTP ${s}${detail}`, s >= 500 ? { status: s, retryAfterMs: retryAfterOf() } : { status: s });
  }

  /**
   * A gateway GET: queued behind earlier requests, retried once on server and network
   * errors with jitter up to 2 s. Returns the parsed body.
   * @param {string} cloudId
   * @param {string} path under /rest/api/3
   * @param {URLSearchParams} query
   */
  async function get(cloudId, path, query) {
    // The cloud ID is one encoded path segment: a stored or pasted value must never alter routing (thymer-jira-5ch).
    const url = `${GATEWAY_ORIGIN}/ex/jira/${encodeURIComponent(cloudId)}${path}${query.size ? `?${query}` : ""}`;
    const run = pace.tail.then(async () => {
      // A demanded wait holds every client on this pace; a cancelled one still ends silent in send (thymer-jira-by7.12).
      const until = pace.untilFor === who ? pace.until ?? 0 : 0;
      if (now() < until && !o.cancelled?.()) throw fail("rate", `GET ${path}: the gateway asked to wait`, { retryAfterMs: until - now() });
      for (let attempt = 0; ; attempt++) {
        try {
          return await send(url, GATEWAY_ORIGIN, true);
        } catch (e) {
          const retryable = e instanceof JiraError && (e.kind === "server" || e.kind === "network") && e.retryAfterMs === undefined;
          if (!retryable || attempt >= 1) {
            // Set inside the queued run, so the tail releases the next request only after the hold exists.
            if (e instanceof JiraError && e.status !== undefined && (e.status === 429 || e.status >= 500)) {
              pace.until = Math.max(pace.untilFor === who ? pace.until ?? 0 : 0, now() + cooldownMs(e));
              pace.untilFor = who;
            }
            throw e;
          }
          await sleep(Math.random() * JITTER_MAX_MS);
        }
      }
    });
    pace.tail = run.then(() => {}, () => {});
    return run;
  }

  let cloudId = o.cloudId ?? "";
  if (!cloudId) {
    // tenant_info carries no Authorization: the token never visits the site host.
    // Any failure here is a cloud-id failure, not retried, so settings asks for a paste.
    if (!host) throw fail("cloud-id", "connect: no site to look the cloud ID up at");
    /** @type {any} */ let info;
    try {
      info = await send(`https://${host}/_edge/tenant_info`, `https://${host}`, false);
    } catch (e) {
      if (isCancelled(e)) throw e; // a cleared token is not a lookup failure settings must ask a paste for
      throw fail("cloud-id", e instanceof Error ? e.message : "the cloud ID lookup failed");
    }
    const found = info && typeof info.cloudId === "string" ? info.cloudId : "";
    if (!found) throw fail("cloud-id", `GET https://${host}/_edge/tenant_info: the reply has no cloudId`);
    cloudId = found;
  }
  // Dot segments survive encodeURIComponent and move the Bearer request off /ex/jira/ (thymer-jira-by7.10).
  if (cloudId === "." || cloudId === "..") throw fail("cloud-id", "connect: the cloud ID is not a valid path segment");

  /**
   * Search and /search/jql cap comments at 20 per issue; the newest 100 replace a capped list,
   * and `total` says what is still missing (thymer-jira-781). A refused list stays capped, so one
   * ticket never stops its whole query (thymer-jira-0t8).
   * @param {string} key @param {any} capped
   */
  async function newestComments(key, capped) {
    const path = `/rest/api/3/issue/${encodeURIComponent(key)}/comment`;
    /** @type {any} */ let data;
    try {
      data = await get(cloudId, path, new URLSearchParams({ orderBy: "-created", maxResults: "100" }));
    } catch (e) {
      if (e instanceof JiraError && (e.kind === "forbidden" || e.kind === "missing")) return capped;
      throw e;
    }
    if (!Array.isArray(data?.comments)) throw fail("invalid-reply", `GET ${path}: the reply has no comments array`);
    return data;
  }

  return {
    cloudId,
    /** The live stop signal this client was built with (F-ffcc3f16a2): refresh.js checks it between writes. */
    cancelled: o.cancelled ?? (() => false),
    /** The account behind the token, with its timeZone. */
    me: async () => {
      /** @type {any} */ const me = await get(cloudId, "/rest/api/3/myself", new URLSearchParams());
      // P0.2: the live reply always names the account; {} would store an "unknown account" (thymer-jira-by7.13).
      if (typeof me?.accountId !== "string") throw fail("invalid-reply", "GET /rest/api/3/myself: the reply has no accountId");
      return me;
    },
    /** The site's Jira fields, system and custom: GET /rest/api/3/field. Settings resolves a typed name or id against it; a team-managed custom field may be missing from it. @returns {Promise<Array<{ id: string, name: string }>>} */
    fields: async () => {
      /** @type {any} */ const data = await get(cloudId, "/rest/api/3/field", new URLSearchParams());
      if (!Array.isArray(data)) throw fail("invalid-reply", "GET /rest/api/3/field: the reply is not an array");
      return data.filter((f) => typeof f?.id === "string" && typeof f?.name === "string").map((f) => ({ id: f.id, name: f.name }));
    },
    /**
     * An async iterator over GET /search/jql. `nextPageToken` is omitted on page 1 and
     * paging stops when it is missing or `isLast` is set (amendment: pages cap at 100).
     * @param {string} jql every JQL must carry a restriction; refresh.js owns that rule
     * @param {string[]} fields one comma-joined parameter, repeated ones would clobber
     * @param {{ max?: number, known?: (issue: any) => any }} [opts] `max`: complete comments for
     * that many issues only; `known`: a completed list already held, instead of a request
     */
    async *search(jql, fields, opts = {}) {
      let seen = 0;
      /** @type {string | undefined} */ let pageToken;
      // A server that repeats a token would otherwise page forever (thymer-jira-6ce).
      /** @type {Set<string>} */ const seenTokens = new Set();
      for (;;) {
        const query = new URLSearchParams({ jql, fields: fields.join(","), maxResults: String(PAGE_SIZE) });
        if (pageToken) query.set("nextPageToken", pageToken);
        /** @type {any} */ const data = await get(cloudId, "/rest/api/3/search/jql", query);
        // P0.3: every page carries issues, empty ones too; a missing array is not an empty page (thymer-jira-by7.13).
        if (!Array.isArray(data?.issues)) throw fail("invalid-reply", "GET /rest/api/3/search/jql: the reply has no issues array");
        // Every consumer reads issue.key; a keyless issue would reach JQL as `key in ()` or a record without identity (22s.19).
        if (!data.issues.every((/** @type {any} */ i) => typeof i?.key === "string" && i.key)) throw fail("invalid-reply", "GET /rest/api/3/search/jql: an issue has no key");
        for (const issue of data.issues) {
          const c = fields.includes("comment") && seen++ < (opts.max ?? Infinity) ? issue.fields?.comment : null;
          if (c && c.total > c.comments?.length) issue.fields.comment = opts.known?.(issue) ?? await newestComments(issue.key, c);
          yield issue;
        }
        const next = typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : undefined;
        // A page that says more follow but names no token would end a query silently cut short (uz5q).
        if (!next && data.isLast === false) throw fail("invalid-reply", "GET /rest/api/3/search/jql: the page says more follow but carries no nextPageToken");
        if (!next || data.isLast) return;
        if (seenTokens.has(next)) throw fail("invalid-reply", `GET /rest/api/3/search/jql: the page token ${next.slice(0, 40)} came back a second time`);
        seenTokens.add(next);
        pageToken = next;
      }
    },
  };
}