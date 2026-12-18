// @ts-check
// Client tests for src/jira.js: a stubbed fetch and a fake clock, no localStorage. Runs in
// Node (node --test). Every case the ticket names for task 3, including the guard that no
// error message ever contains the token.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, JiraError, MIN_GAP_MS, RETRY_AFTER_CAP_MS } from "../src/jira.js";

const TOKEN = "tok-9f8e7d6c-not-a-real-secret"; // a canary, never a real credential shape
const CLOUD = "CLOUD-1";
const GATEWAY = "https://api.atlassian.com";

/** A reply shaped like the parts of Response the client reads. @param {any} init */
const replyOf = (init) => ({
  ok: init.status >= 200 && init.status < 300,
  status: init.status,
  url: init.url, // absent means the client cannot check; only the wrong-origin test sets it
  redirected: init.redirected ?? false,
  // A spec may fail the body read mid-stream (review F7): text() rejects instead of answering.
  text: init.textError ? async () => { throw init.textError; } : async () => (init.body === undefined ? "" : typeof init.body === "string" ? init.body : JSON.stringify(init.body)),
  headers: { get: (/** @type {string} */ name) => init.headers?.[name.toLowerCase()] ?? null },
});

/**
 * A connect() wired to a handler-driven stub fetch and a fake clock. The handler sees the
 * call number (1-based); it returns a reply spec or throws.
 * @param {(call: number, url: string) => any} handler
 * @param {{ cloudId?: string, site?: string, cancelled?: () => boolean }} [o]
 */
function harness(handler, o = {}) {
  /** @type {Array<{ url: string, init: any }>} */ const calls = [];
  /** @type {number[]} */ const waits = [];
  let t = 1_700_000_000_000;
  const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    return replyOf(handler(calls.length, url));
  };
  const client = connect({
    site: o.site ?? "exampleco.atlassian.net",
    token: TOKEN,
    cloudId: o.cloudId,
    cancelled: o.cancelled,
    fetch: /** @type {import("../src/jira.js").FetchLike} */ (fakeFetch),
    now: () => t,
    sleep: async (/** @type {number} */ ms) => { waits.push(ms); t += ms; },
  });
  return { client, calls, waits };
}

/** The thrown JiraError of a rejected promise. @param {Promise<unknown>} p */
async function jiraErr(p) {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof JiraError, `expected a JiraError, got ${String(e)}`);
    return /** @type {JiraError} */ (e);
  }
  assert.fail("the call should have thrown");
}

/** The JiraError a search throws while drained. @param {any} jira @param {string} [jql] */
const drainErr = (jira, jql = "project = DEMO") => jiraErr((async () => { for await (const _ of jira.search(jql, ["key"])) void _; })());

test("200: me() and search() answer from the pinned gateway", async () => {
  const myself = { accountId: "acc-1", displayName: "Ada Lovelace", timeZone: "Europe/Berlin" };
  const { client, calls } = harness((call) => (call === 1 ? { status: 200, body: myself } : { status: 200, body: { issues: [{ key: "A-1" }] } }), { cloudId: CLOUD });
  const jira = await client;
  assert.equal(jira.cloudId, CLOUD);
  assert.deepEqual(await jira.me(), myself);
  assert.equal(calls[0].url, `${GATEWAY}/ex/jira/${CLOUD}/rest/api/3/myself`);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`);
  const seen = [];
  for await (const issue of jira.search("project = DEMO", ["summary", "status"])) seen.push(issue);
  assert.deepEqual(seen, [{ key: "A-1" }]);
  const url = new URL(calls[1].url);
  assert.equal(url.origin + url.pathname, `${GATEWAY}/ex/jira/${CLOUD}/rest/api/3/search/jql`);
  assert.equal(url.searchParams.get("jql"), "project = DEMO");
  assert.equal(url.searchParams.get("fields"), "summary,status"); // one comma-joined parameter
  assert.equal(url.searchParams.get("maxResults"), "100"); // P0.3 page cap
  assert.equal(url.searchParams.has("nextPageToken"), false); // omitted on page 1
});

test("400 maps to bad-request", async () => {
  const { client } = harness(() => ({ status: 400, body: { message: "Unbounded JQL queries are not allowed here" } }), { cloudId: CLOUD });
  const jira = await client;
  const e = await jiraErr(jira.me());
  assert.equal(e.kind, "bad-request");
  assert.equal(e.status, 400);
  assert.match(e.message, /Unbounded JQL/);
});

test("401 maps to auth", async () => {
  const { client } = harness(() => ({ status: 401, body: { message: "not authorized" } }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "auth");
  assert.equal(e.status, 401);
});

test("403 maps to forbidden", async () => {
  const { client } = harness(() => ({ status: 403, body: {} }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "forbidden");
});

test("404 maps to missing", async () => {
  const { client } = harness(() => ({ status: 404, body: {} }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "missing");
});

test("429 throws rate immediately with retryAfterMs, capped at RETRY_AFTER_CAP_MS", async () => {
  const { client, calls } = harness(() => ({ status: 429, headers: { "retry-after": "120" } }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "rate");
  assert.equal(e.retryAfterMs, 120_000);
  assert.equal(calls.length, 1); // no retry: refresh.js applies the shared cooldown
  // A fresh client: the first one's pace now holds every request for the demanded wait (thymer-jira-by7.12).
  const big = harness(() => ({ status: 429, headers: { "retry-after": "999999" } }), { cloudId: CLOUD });
  const capped = await jiraErr((await big.client).me());
  assert.equal(capped.retryAfterMs, RETRY_AFTER_CAP_MS);
});

test("a Retry-After HTTP-date is measured from the clock, and an unparseable one leaves retryAfterMs undefined", async () => {
  // The harness clock sits at 1_700_000_000_000; toUTCString() carries whole seconds.
  const dated = new Date(1_700_000_060_000).toUTCString();
  const { client } = harness(() => ({ status: 429, headers: { "retry-after": dated } }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "rate");
  assert.equal(e.retryAfterMs, 60_000); // Date.parse(after) - now()
  const junk = harness(() => ({ status: 429, headers: { "retry-after": "not a date" } }), { cloudId: CLOUD });
  const e2 = await jiraErr((await junk.client).me());
  assert.equal(e2.kind, "rate");
  assert.equal(e2.retryAfterMs, undefined); // refresh.js clamps the missing value to its floor
});

test("a 5xx with Retry-After carries retryAfterMs and is not retried (jhk.55)", async () => {
  const { client, calls } = harness(() => ({ status: 503, headers: { "retry-after": "300" }, body: {} }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "server");
  assert.equal(e.retryAfterMs, 300_000);
  assert.equal(calls.length, 1); // the server asked us to wait: no immediate retry
});

test("5xx retries once with bounded jitter, then succeeds", async () => {
  const { client, calls, waits } = harness((call) => (call === 1 ? { status: 503, body: {} } : { status: 200, body: { accountId: "acc-1" } }), { cloudId: CLOUD });
  const me = await (await client).me();
  assert.equal(me.accountId, "acc-1");
  assert.equal(calls.length, 2);
  assert.ok(waits.length >= 1 && waits.every((ms) => ms >= 0 && ms <= 2000), `jitter waits out of bounds: ${waits}`);
});

test("a network TypeError becomes JiraError(network) after one retry", async () => {
  /** @type {Array<{ url: string, init: any }>} */ const calls = [];
  let t = 0;
  const fetcher = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    throw new TypeError("fetch failed");
  };
  const client = connect({ site: "exampleco.atlassian.net", token: TOKEN, cloudId: CLOUD, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fetcher), now: () => t, sleep: async (/** @type {number} */ ms) => { t += ms; } });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "network");
  assert.equal(calls.length, 2); // one retry
});

test("a body that fails mid-stream becomes JiraError(network) after one retry", async () => {
  // The fetch itself answers; res.text() rejects while reading the body.
  const { client, calls } = harness(() => ({ status: 200, textError: new TypeError("stream cut short") }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "network");
  assert.match(e.message, /stream cut short/);
  assert.ok(!e.message.includes(TOKEN), "the message never carries the token");
  assert.equal(calls.length, 2); // one retry
});

test("TimeoutError becomes JiraError(network)", async () => {
  const fetcher = async () => {
    throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" });
  };
  const client = connect({ site: "s.atlassian.net", token: TOKEN, cloudId: CLOUD, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fetcher), now: () => 0, sleep: async () => {} });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "network");
  assert.match(e.message, /timeout/);
});

test("a 200 body that is not JSON becomes invalid-reply and is not retried", async () => {
  const { client, calls } = harness(() => ({ status: 200, body: "<html>gateway page</html>" }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "invalid-reply");
  assert.equal(calls.length, 1);
});

test("requests pin the gateway origin and set redirect: error", async () => {
  const { client, calls } = harness(() => ({ status: 200, body: { accountId: "acc-1" } }), { cloudId: CLOUD, site: "https://Elsewhere.Atlassian.net/deep/path" });
  await (await client).me();
  assert.ok(calls[0].url.startsWith(`${GATEWAY}/ex/jira/${CLOUD}/`));
  assert.equal(calls[0].init.redirect, "error");
});

test("the cloud ID is encoded into the gateway path", async () => {
  // A stored or pasted cloudId must never alter routing: it is one path segment (thymer-jira-5ch).
  const { client, calls } = harness(() => ({ status: 200, body: { accountId: "acc-1" } }), { cloudId: "abc/../../other" });
  await (await client).me();
  assert.ok(calls[0].url.includes("/ex/jira/abc%2F..%2F..%2Fother/"), `a raw path segment survived into ${calls[0].url}`);
});

test("an answer from another origin is rejected", async () => {
  const { client } = harness(() => ({ status: 200, body: {}, url: "https://evil.example/ex/jira/CLOUD-1/rest/api/3/myself" }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "network");
  assert.match(e.message, /another origin/);
});

test("search pages over nextPageToken and stops on isLast", async () => {
  const { client, calls } = harness((call) =>
    call === 1
      ? { status: 200, body: { issues: [{ key: "A-1" }, { key: "A-2" }], nextPageToken: "NEXT-1" } }
      : { status: 200, body: { issues: [{ key: "A-3" }], nextPageToken: "NEXT-2", isLast: true } }, { cloudId: CLOUD });
  const seen = [];
  for await (const issue of (await client).search("key in (A-1)", ["key"])) seen.push(issue.key);
  assert.deepEqual(seen, ["A-1", "A-2", "A-3"]);
  assert.equal(calls.length, 2); // isLast ends paging even with a token present
  const first = new URL(calls[0].url).searchParams;
  const second = new URL(calls[1].url).searchParams;
  assert.equal(first.has("nextPageToken"), false);
  assert.equal(second.get("nextPageToken"), "NEXT-1");
});

test("a page that says more follow but carries no token fails as invalid-reply (uz5q)", async () => {
  const { client } = harness(() => ({ status: 200, body: { issues: [{ key: "A-1" }], isLast: false } }), { cloudId: CLOUD });
  /** @type {string[]} */ const seen = [];
  const e = await jiraErr((async () => { for await (const issue of (await client).search("key in (A-1)", ["key"])) seen.push(issue.key); })());
  assert.equal(e.kind, "invalid-reply");
  assert.deepEqual(seen, ["A-1"]);
  // A last page that omits both isLast and the token still ends normally.
  const plain = harness(() => ({ status: 200, body: { issues: [{ key: "B-1" }] } }), { cloudId: CLOUD });
  /** @type {string[]} */ const got = [];
  for await (const issue of (await plain.client).search("key in (B-1)", ["key"])) got.push(issue.key);
  assert.deepEqual(got, ["B-1"]);
});

test("search ends with invalid-reply when a page token repeats", async () => {
  // The same token on every page would loop forever without the seen-set guard (thymer-jira-6ce).
  // The cap only fires on unguarded code: it turns the hang into a fast, wrong-kind failure.
  const CAP = 10;
  const { client } = harness((call) =>
    call <= CAP ? { status: 200, body: { issues: [{ key: "A-1" }], nextPageToken: "STUCK" } } : { status: 400, body: {} }, { cloudId: CLOUD });
  const jira = await client;
  const e = await drainErr(jira);
  assert.equal(e.kind, "invalid-reply");
});

test("search ends with invalid-reply on a token cycle A,B,A", async () => {
  const CAP = 10;
  const tokens = ["CYC-A", "CYC-B"];
  const { client } = harness((call) =>
    call <= CAP ? { status: 200, body: { issues: [], nextPageToken: tokens[(call - 1) % 2] } } : { status: 400, body: {} }, { cloudId: CLOUD });
  const jira = await client;
  const e = await drainErr(jira);
  assert.equal(e.kind, "invalid-reply");
});

test("two clients sharing one pace are spaced by MIN_GAP_MS", async () => {
  // One pace object means one queue across clients: concurrent pastes and refresh cannot
  // fire at the same instant (thymer-jira-o8i). Injected clock, no real sleep.
  const pace = { at: -Infinity, tail: Promise.resolve() };
  let t = 0;
  /** @type {number[]} */ const fetchTimes = [];
  const fetcher = async (/** @type {string} */ url) => {
    fetchTimes.push(t);
    return replyOf({ status: 200, body: { accountId: "acc-1" } });
  };
  const shared = { site: "exampleco.atlassian.net", token: TOKEN, cloudId: CLOUD, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fetcher), now: () => t, sleep: async (/** @type {number} */ ms) => { t += ms; }, pace };
  const a = await connect({ ...shared });
  const b = await connect({ ...shared });
  await Promise.all([a.me(), b.me()]);
  assert.equal(fetchTimes.length, 2);
  assert.equal(fetchTimes[1] - fetchTimes[0], MIN_GAP_MS, `expected the two requests ${MIN_GAP_MS} ms apart, got ${fetchTimes[1] - fetchTimes[0]} ms`);
});

test("cloud ID lookup: uses tenant_info without an Authorization header", async () => {
  const { client, calls } = harness(() => ({ status: 200, body: { cloudId: "FROM-TENANT" } }), { site: "https://Exampleco.Atlassian.net/" });
  const jira = await client;
  assert.equal(jira.cloudId, "FROM-TENANT");
  assert.equal(calls[0].url, "https://exampleco.atlassian.net/_edge/tenant_info");
  assert.equal(calls[0].init.headers.authorization, undefined); // never send the token to the site
});

test("cloud ID lookup failure becomes JiraError(cloud-id): non-2xx, missing field, network", async () => {
  const non2xx = harness(() => ({ status: 500, body: {} }));
  const e1 = await jiraErr(non2xx.client); // connect itself must reject
  assert.equal(e1.kind, "cloud-id");
  assert.equal(non2xx.calls.length, 1); // a failed lookup is not retried

  const missing = harness(() => ({ status: 200, body: { hello: "world" } }));
  const e2 = await jiraErr(missing.client);
  assert.equal(e2.kind, "cloud-id");

  let t = 0;
  const thrower = async () => { throw new TypeError("Failed to fetch"); };
  const e3 = await jiraErr(connect({ site: "exampleco.atlassian.net", token: TOKEN, fetch: /** @type {import("../src/jira.js").FetchLike} */ (thrower), now: () => t, sleep: async () => {} }));
  assert.equal(e3.kind, "cloud-id");
});

test("a cancelled client throws JiraError(cancelled) before any fetch and is never retried (F-d359c20615)", async () => {
  let gone = false;
  const { client, calls } = harness(() => ({ status: 200, body: { accountId: "acc-1" } }), { cloudId: CLOUD, cancelled: () => gone });
  const jira = await client;
  assert.equal(jira.cancelled(), false); // the client type exposes the live signal
  await jira.me(); // while the round is alive requests go out as usual
  gone = true;
  const e = await drainErr(jira);
  assert.equal(e.kind, "cancelled");
  assert.equal(calls.length, 1); // the cancelled request never reached fetch, and it is not retried
});

test("a cancelled cloud ID lookup stays cancelled instead of becoming cloud-id (F-d359c20615)", async () => {
  const { client, calls } = harness(() => ({ status: 200, body: { cloudId: "FROM-TENANT" } }), { cancelled: () => true }); // no stored cloud ID: the tenant_info path
  const e = await jiraErr(client); // connect itself must reject
  assert.equal(e.kind, "cancelled");
  assert.equal(calls.length, 0);
});

test("no error message contains the token", async () => {
  const SECRET = "leak-canary-xyz-123";
  // the server echoes the token back inside a 401 message; redact() must remove it
  const fakeFetch = async () => replyOf({ status: 401, body: { message: `invalid token ${SECRET} for you` } });
  const leaked = await jiraErr(connect({ site: "exampleco.atlassian.net", token: SECRET, cloudId: CLOUD, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fakeFetch), now: () => 0, sleep: async () => {} }).then((j) => j.me()));
  assert.ok(!leaked.message.includes(SECRET), "the token leaked into an error message");
  assert.match(leaked.message, /\*\*\*/);
});

test("a long gateway message is redacted before it is cut (thymer-jira-by7.8)", async () => {
  // The token straddles the 200-character cut: cutting first would keep a prefix redact() cannot match.
  const { client } = harness(() => ({ status: 403, body: { message: "x".repeat(195) + TOKEN } }), { cloudId: CLOUD });
  const e = await jiraErr((await client).me());
  assert.equal(e.kind, "forbidden");
  assert.ok(!e.message.includes(TOKEN.slice(0, 5)), "a prefix of the token survived the cut");
});

test("a dot-only cloud ID is rejected at connect (thymer-jira-by7.10)", async () => {
  // "." and ".." survive encodeURIComponent and the URL parser resolves them out of /ex/jira/.
  for (const cloudId of [".", ".."]) {
    const { client, calls } = harness(() => ({ status: 200, body: { accountId: "acc-1" } }), { cloudId });
    const e = await jiraErr(client);
    assert.equal(e.kind, "cloud-id", `cloud ID ${cloudId}`);
    assert.equal(calls.length, 0);
  }
  const looked = harness(() => ({ status: 200, body: { cloudId: ".." } }));
  assert.equal((await jiraErr(looked.client)).kind, "cloud-id");
});

test("a search reply without an issues array is invalid-reply (thymer-jira-by7.13)", async () => {
  // Read as empty, the reply would say no issue matches and drop every key from a result note.
  const { client } = harness(() => ({ status: 200, body: {} }), { cloudId: CLOUD });
  const jira = await client;
  const e = await drainErr(jira);
  assert.equal(e.kind, "invalid-reply");
});

test("a myself reply without accountId is invalid-reply (thymer-jira-by7.13)", async () => {
  const { client } = harness(() => ({ status: 200, body: {} }), { cloudId: CLOUD });
  assert.equal((await jiraErr((await client).me())).kind, "invalid-reply");
});

test("a token cleared during the pacing wait sends nothing (thymer-jira-by7.7)", async () => {
  let gone = false;
  let t = 0;
  /** @type {string[]} */ const calls = [];
  const fetcher = async (/** @type {string} */ url) => (calls.push(url), replyOf({ status: 200, body: { accountId: "acc-1" } }));
  // The second me() waits MIN_GAP_MS for its slot; the token goes during that wait.
  const jira = await connect({ site: "exampleco.atlassian.net", token: TOKEN, cloudId: CLOUD, cancelled: () => gone, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fetcher), now: () => t, sleep: async (/** @type {number} */ ms) => { gone = true; t += ms; } });
  const [first, second] = await Promise.allSettled([jira.me(), jira.me()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.equal(/** @type {any} */ (second).reason.kind, "cancelled");
  assert.equal(calls.length, 1);
});

test("a reply that lands after the token was cleared is dropped (thymer-jira-by7.7)", async () => {
  let gone = false;
  const { client } = harness(() => { gone = true; return { status: 200, body: { accountId: "acc-1" } }; }, { cloudId: CLOUD, cancelled: () => gone });
  assert.equal((await jiraErr((await client).me())).kind, "cancelled");
});

/** Two clients on one pace, one fake fetch and one fake clock; the first fetch answers 429 Retry-After: 30. */
async function heldPace() {
  const pace = { at: -Infinity, tail: Promise.resolve() };
  let t = 0;
  /** @type {string[]} */ const calls = [];
  const fetcher = async (/** @type {string} */ url) => (calls.push(url), replyOf(calls.length === 1 ? { status: 429, headers: { "retry-after": "30" } } : { status: 200, body: { accountId: "acc-1" } }));
  const opts = { site: "exampleco.atlassian.net", token: TOKEN, cloudId: CLOUD, fetch: /** @type {import("../src/jira.js").FetchLike} */ (fetcher), now: () => t, sleep: async (/** @type {number} */ ms) => { t += ms; }, pace };
  return { calls, opts, a: await connect({ ...opts }), b: await connect({ ...opts }) };
}

test("a queued request on the shared pace waits out a 429 (thymer-jira-by7.12)", async () => {
  const { calls, a, b } = await heldPace();
  const settled = await Promise.allSettled([a.me(), b.me()]);
  assert.deepEqual(settled.map((s) => s.status === "rejected" && s.reason.kind), ["rate", "rate"]);
  assert.equal(calls.length, 1);
});

test("a Test connection client built during the hold reports rate (thymer-jira-by7.12)", async () => {
  // Settings builds a fresh client on the plugin's shared pace and passes no cancel signal.
  const { calls, a, opts } = await heldPace();
  await jiraErr(a.me());
  const tester = await connect({ ...opts, cancelled: undefined });
  assert.equal((await jiraErr(tester.me())).kind, "rate");
  assert.equal(calls.length, 1);
});

test("a 429 that lands after cancellation still holds the shared pace (thymer-jira-by7.33)", async () => {
  const { calls, opts } = await heldPace();
  let gone = false;
  const fetch = /** @type {import("../src/jira.js").FetchLike} */ (async (url, init) => { gone = true; return opts.fetch(url, init); });
  const a = await connect({ ...opts, fetch, cancelled: () => gone });
  assert.equal((await jiraErr(a.me())).kind, "cancelled", "the late reply is still dropped");
  const tester = await connect({ ...opts, cancelled: undefined });
  assert.equal((await jiraErr(tester.me())).kind, "rate");
  assert.equal(calls.length, 1);
});

test("a search page holding an issue without a key is an invalid reply (thymer-jira-22s.19)", async () => {
  const { client } = harness(() => ({ status: 200, body: { issues: [{}] } }), { cloudId: CLOUD });
  const jira = await client;
  const e = await drainErr(jira);
  assert.equal(e.kind, "invalid-reply");
});

test("search completes a capped comment list with the newest 100 (781)", async () => {
  const c = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ id: String(i) }));
  const { client, calls } = harness((call) => (call === 1
    ? { status: 200, body: { issues: [{ key: "A-1", fields: { comment: { total: 25, comments: c(20) } } }, { key: "A-2", fields: { comment: { total: 2, comments: c(2) } } }] } }
    : { status: 200, body: { total: 25, comments: c(25) } }), { cloudId: CLOUD });
  const seen = [];
  for await (const issue of (await client).search("project = DEMO", ["comment"])) seen.push(issue.fields.comment.comments.length);
  assert.deepEqual(seen, [25, 2]);
  assert.equal(calls.length, 2, "only the capped issue costs a request");
  const url = new URL(calls[1].url);
  assert.equal(url.pathname, `/ex/jira/${CLOUD}/rest/api/3/issue/A-1/comment`);
  assert.equal(url.search, "?orderBy=-created&maxResults=100");
});

const capped = (/** @type {string} */ key) => ({ key, fields: { comment: { total: 25, comments: [{ id: "0" }] } } });
const page = (/** @type {any[]} */ ...issues) => ({ status: 200, body: { issues } });

/** @param {any} jira @param {any} [opts] */
async function commentCounts(jira, opts) {
  const out = [];
  for await (const issue of jira.search("project = DEMO", ["comment"], opts)) out.push(issue.fields.comment.comments.length);
  return out;
}

test("search completes no comments past opts.max (4y7)", async () => {
  const { client, calls } = harness((call) => (call === 1 ? page(capped("A-1"), capped("A-2")) : { status: 200, body: { total: 25, comments: [{}, {}] } }), { cloudId: CLOUD });
  assert.deepEqual(await commentCounts(await client, { max: 1 }), [2, 1]);
  assert.equal(calls.length, 2);
});

test("a comment list opts.known returns costs no request (p1k)", async () => {
  const { client, calls } = harness(() => page(capped("A-1")), { cloudId: CLOUD });
  assert.deepEqual(await commentCounts(await client, { known: () => ({ total: 25, comments: [{}, {}, {}] }) }), [3]);
  assert.equal(calls.length, 1);
});

test("a refused comment request keeps the capped list (0t8)", async () => {
  for (const status of [403, 404]) {
    const { client } = harness((call) => (call === 1 ? page(capped("A-1")) : { status, body: {} }), { cloudId: CLOUD });
    assert.deepEqual(await commentCounts(await client), [1]);
  }
});

test("an unknown 4xx is not a bad key (qsa)", async () => {
  for (const status of [405, 410, 422]) {
    const { client } = harness(() => ({ status, body: {} }), { cloudId: CLOUD });
    const e = await drainErr(await client, "key = A-1");
    assert.equal(e.kind, "invalid-reply", String(status));
  }
});

test("a rejected JQL reports Jira's reason and never the query or the cloud ID (lqh)", async () => {
  const { client } = harness(() => ({ status: 400, body: { errorMessages: ["The value 'NOPE' does not exist for the field 'project'."], errors: {} } }), { cloudId: CLOUD });
  const jira = await client;
  const e = await drainErr(jira, "project = NOPE");
  assert.equal(e.kind, "bad-request");
  assert.match(e.message, /does not exist for the field 'project'/);
  assert.ok(!e.message.includes("jql=") && !e.message.includes(CLOUD), e.message);
});

test("a cancelled request in flight is aborted, not held until the timeout (g6f)", async () => {
  let gone = false;
  /** @type {import("../src/jira.js").FetchLike} */
  const fetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); });
  const jira = await connect({ site: "exampleco.atlassian.net", token: TOKEN, cloudId: CLOUD, fetch, cancelled: () => gone });
  const p = jira.me();
  setTimeout(() => { gone = true; }, 10);
  assert.equal((await jiraErr(p)).kind, "cancelled");
});

test("a 429 under one token does not hold a client with another token (g6f)", async () => {
  const { calls, a, opts } = await heldPace();
  await jiraErr(a.me());
  const tester = await connect({ ...opts, token: "another-token", cancelled: undefined });
  assert.equal((await tester.me()).accountId, "acc-1");
  assert.equal(calls.length, 2);
});

test("fields() lists the site's fields from GET /rest/api/3/field and drops malformed entries (kvl7.22)", async () => {
  const body = [{ id: "summary", name: "Summary", custom: false }, { id: "customfield_10016", name: "Story Points", custom: true }, { id: 7, name: "bad" }, null];
  const { client, calls } = harness(() => ({ status: 200, body }), { cloudId: CLOUD });
  const jira = await client;
  assert.deepEqual(await jira.fields(), [{ id: "summary", name: "Summary" }, { id: "customfield_10016", name: "Story Points" }]);
  assert.equal(calls[0].url, `${GATEWAY}/ex/jira/${CLOUD}/rest/api/3/field`);
});

test("a field reply that is no array is invalid-reply (kvl7.22)", async () => {
  const { client } = harness(() => ({ status: 200, body: { fields: [] } }), { cloudId: CLOUD });
  assert.equal((await jiraErr((await client).fields())).kind, "invalid-reply");
});
