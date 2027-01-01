// @ts-check
// Unit tests for the Paste journey in src/paste.js (thymer-jira-4mg and the group E tickets
// that followed it: 90c self-write segments, abw Retry-After cooldown, 4jr empty site, 60w
// live siteMismatch). plugin.js cannot be imported under Node (it extends the AppPlugin
// global), so paste.js takes its dependencies injected and everything here drives it directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { NOT_FOUND_TTL_MS, fetchIssues, runPaste, siteMismatchOf } from "../src/paste.js";
import { expiring } from "../src/store.js";
import { fakeJira, jiraErr, mkIssue } from "./fakes.js";

const SITE = "exampleco.atlassian.net";
/** A line with one bare-text segment carrying the given text. @param {string} text */
const textSegs = (text) => [{ type: "text", text }];

/**
 * Response script for the shared fakeJira double (test/fakes.js): answers a `key = <KEY>` or
 * `key in (<K1>, <K2>)` search only with scripted issues carrying a searched key, throws one error
 * on any search, or answers a 400 to any search that names one of `badKeys`.
 * @param {{ issues?: any[], error?: unknown, badKeys?: string[] }} [opts]
 */
const gateway = (opts = {}) => fakeJira({
  respond: (jql) => {
    if (opts.error) throw opts.error;
    const list = /^key in \((.*)\)$/.exec(jql);
    const searched = list ? list[1].split(", ") : jql.startsWith("key = ") ? [jql.slice("key = ".length)] : []; // answer the searched keys only
    if (searched.some((k) => opts.badKeys?.includes(k))) throw jiraErr("bad-request");
    return { issues: (opts.issues ?? []).filter((issue) => searched.includes(issue.key)) };
  },
});

/**
 * One Paste harness: the store's line surface with the real self-write semantics (fresh AND
 * signature match, src/store.js), a fresh session and recorded side effects.
 * @param {{ segs?: any[], cfg?: any, client?: any, auth?: any, claimsLine?: (segments: PluginLineItemSegment[]) => boolean }} [opts]
 */
function harness(opts = {}) {
  let segs = opts.segs ?? textSegs("see AB-1 now");
  /** @type {Map<string, string>} */ const selfWrites = new Map();
  /** @type {Array<[string, any]>} */ const isSelfWriteCalls = [];
  /** @type {Array<{ line: string, key: string, title: string }>} */ const added = [];
  /** @type {any[][]} */ const replaced = [];
  /** @type {Array<any>} */ const connects = [];
  /** @type {string[]} */ const statuses = [];
  /** @type {Array<[string, number]>} */ const scheduled = [];
  /** Every setWatermark call the journey made on store.state (F-cf917e0aa8). @type {number[]} */ const wmCleared = [];
  /** Every eligibleForPaste line guid the journey asked for (F-1d98caff23). @type {string[]} */ const eligibleCalls = [];
  const session = { issueCache: new Map(), notFound: expiring(NOT_FOUND_TTL_MS), lastIssue: null, timeZone: "UTC", authHalt: false, localCooldownUntil: 0, running: false };
  let auth = opts.auth === undefined ? { site: SITE, token: "tok", cloudId: "cloud-1" } : opts.auth;
  const deps = {
    // The paste journey touches `lines` and `state.setWatermark`; the cast carries that until a full Store fake exists.
    store: () => /** @type {any} */ ({ lines: {
      index: () => [],
      add: async (/** @type {string} */ line, /** @type {string} */ key, /** @type {string} */ title) => (added.push({ line, key, title }), true),
      eligibleForPaste: async (/** @type {string} */ lineGuid) => (eligibleCalls.push(lineGuid), true),
      readSegments: async () => segs,
      replaceSegments: async (/** @type {string} */ line, /** @type {any[]} */ next, /** @type {any[]} */ expected) => {
        assert.deepEqual(expected, segs, "the write names the segments it was derived from (by7.2)");
        selfWrites.set(line, JSON.stringify(next)); // the real store marks its own write (src/store.js)
        segs = next;
        replaced.push(next);
        return true;
      },
      isSelfWrite: (/** @type {string} */ line, /** @type {any} */ segments) => {
        isSelfWriteCalls.push([line, segments]);
        // The store owns the TTL (src/store.js SELF_WRITE_TTL_MS); paste only needs the signature compare.
        // JSON.stringify(undefined) is undefined, so a call without segments is false, as in the store (90c).
        return selfWrites.get(line) === JSON.stringify(segments);
      },
    }, state: { setWatermark: async () => (wmCleared.push(Date.now()), true) } }),
    auth: () => auth,
    cfg: () => opts.cfg ?? { site: SITE, template: "%key% %summary%", level: "minimal", targets: [] },
    session,
    connect: async (/** @type {any} */ a) => (connects.push(a), opts.client),
    setStatus: (/** @type {string} */ t) => statuses.push(t),
    describe: (/** @type {any} */ e) => `Jira: ${String(e?.message ?? e)}`,
    schedule: (/** @type {string} */ g, /** @type {number} */ r) => scheduled.push([g, r]),
    siteMismatch: () => false,
    claimsLine: opts.claimsLine,
  };
  return { session, deps, connects, statuses, scheduled, added, replaced, isSelfWriteCalls, wmCleared, eligibleCalls, setSegs: (/** @type {any[]} */ next) => (segs = next), setAuth: (/** @type {any} */ a) => (auth = a) };
}

test("a bare key converts to a link once and lands in the link index", async () => {
  const client = gateway({ issues: [mkIssue("AB-1")] });
  const h = harness({ client });
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].jql, "key = AB-1");
  assert.equal(h.replaced.length, 1); // one write for the whole line
  const links = h.replaced[0].filter((/** @type {any} */ s) => s.type === "linkobj");
  assert.equal(links.length, 1);
  assert.match(links[0].text.link, /\/browse\/AB-1$/);
  assert.deepEqual(h.added.map((a) => [a.line, a.key]), [["L1", "AB-1"]]);
  assert.equal(h.session.issueCache.has("AB-1"), true); // fetched issues are cached for the session
});

test("a line a line command claims is never converted, however long it idles (kvl7.18)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1")] });
  /** @type {PluginLineItemSegment[][]} */ const asked = [];
  const claimed = harness({ client, segs: textSegs("!jira AB-1"), claimsLine: (s) => (asked.push(s), true) });
  await runPaste(claimed.deps, "L1", 0);
  assert.deepEqual(asked, [textSegs("!jira AB-1")], "the line's segments are asked, once");
  assert.equal(client.calls.length, 0, "no request");
  assert.deepEqual([claimed.replaced.length, claimed.eligibleCalls.length], [0, 0], "no write, and the key scan never ran");
  const free = harness({ client, segs: textSegs("!jira AB-1"), claimsLine: () => false }); // positive control: the same line, not claimed
  await runPaste(free.deps, "L1", 0);
  assert.equal(free.replaced.length, 1);
  const none = harness({ client, segs: textSegs("!jira AB-1") }); // no claims wired: Paste behaves as before
  await runPaste(none.deps, "L1", 0);
  assert.equal(none.replaced.length, 1);
  // A command-like line that holds a link: the stub says "not claimed", so Paste runs its own journey past the claim check, finds no bare key (a link is never rewritten) and writes nothing.
  const linkSegs = [{ type: "text", text: "!jira " }, { type: "linkobj", text: { link: `https://${SITE}/browse/AB-1`, title: "AB-1 kept" } }];
  /** @type {PluginLineItemSegment[][]} */ const askedLinked = [];
  const linkedClient = gateway({ issues: [mkIssue("AB-1")] });
  const linked = harness({ client: linkedClient, segs: linkSegs, claimsLine: (s) => (askedLinked.push(s), false) });
  await runPaste(linked.deps, "L1", 0);
  assert.deepEqual(askedLinked, [linkSegs], "Paste asked the claim about the line and went on");
  assert.deepEqual([linkedClient.calls.length, linked.replaced.length], [0, 0], "the link needs no request and no write");
});

test("a command that registers while Jira is fetched keeps its line", async () => {
  let registered = false;
  // The command registers during the request, as a plugin that loads while Paste waits would.
  const client = fakeJira({ respond: () => { registered = true; return { issues: [mkIssue("AB-1")] }; } });
  const h = harness({ client, segs: textSegs("!jira AB-1"), claimsLine: () => registered });
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.length, 1, "the first ask said no, so the fetch ran");
  assert.deepEqual([h.replaced.length, h.added.length, h.scheduled.length], [0, 0, 0], "no write, no index entry, no restart");
  assert.deepEqual(await h.deps.store().lines.readSegments("L1"), textSegs("!jira AB-1"), "the line keeps its text");
});

test("a line that changed during the requests restarts through schedule, up to the cap", async () => {
  // The line changes while the request is in flight: design G1 says abort and restart.
  /** A client whose search edits the line before answering: respond() runs inside search(),
   * ahead of the yielded issue — the same moment the mutation happens live. @param {any} h */
  const mutatingClient = (h) => fakeJira({
    respond: () => {
      h.setSegs(textSegs("see AB-1 and CD-2 now"));
      return { issues: [mkIssue("AB-1")] };
    },
  });
  const hA = harness();
  hA.deps.connect = async () => mutatingClient(hA);
  await runPaste(hA.deps, "L1", 0);
  assert.deepEqual(hA.scheduled, [["L1", 1]]); // the restart goes back through the debounced schedule
  assert.equal(hA.replaced.length, 0);

  // At the cap (3) no further restart is scheduled — continuous typing cannot loop forever.
  const hB = harness();
  hB.deps.connect = async () => mutatingClient(hB);
  await runPaste(hB.deps, "L1", 3);
  assert.deepEqual(hB.scheduled, []);
  assert.equal(hB.replaced.length, 0); // and nothing is written either
});

test("a write refused because the line changed restarts through schedule (by7.31)", async () => {
  const h = harness({ client: gateway({ issues: [mkIssue("AB-1")] }) });
  const store = h.deps.store();
  store.lines.replaceSegments = async () => false; // another device edited the line: no local event follows
  h.deps.store = () => store;
  await runPaste(h.deps, "L1", 1);
  assert.deepEqual(h.scheduled, [["L1", 2]]);
  assert.deepEqual(h.added, [], "nothing is indexed for an unwritten line");
});

test("a 401 halts the device: no more calls until a new token passes", async () => {
  const client = gateway({ error: jiraErr("auth") });
  const h = harness({ client });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.session.authHalt, true);
  assert.equal(h.statuses.length, 1);
  assert.equal(h.replaced.length, 0);
  await runPaste(h.deps, "L1", 0); // the halt gate closes before any request
  assert.equal(client.calls.length, 1);
});

test("a key Jira answers nothing for is negative-cached and never re-queried", async () => {
  const client = gateway({ issues: [] }); // SHA-256 and UTF-8 look like keys but resolve to nothing
  const h = harness({ client, segs: textSegs("hashing SHA-256 over UTF-8") });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.session.notFound.has("SHA-256"), true);
  assert.equal(h.session.notFound.has("UTF-8"), true);
  // fpag: an empty key-in reply means no requested key exists under any key (a moved key always
  // answers under its new key, 9ud), so the bare tokens cost one search, not one per absent key.
  assert.equal(client.calls.length, 1); // was 3 (one key-in search, then each absent key alone)
  assert.equal(h.replaced.length, 0); // nothing converted: the line stays plain text
  await runPaste(h.deps, "L1", 0); // a second keystroke on the same line must not re-query them
  assert.equal(client.calls.length, 1);
});

test("an empty key-in reply sends no request for URL keys either (fpag)", async () => {
  const client = gateway({ issues: [] }); // both keys came from browse URLs, so neither is bare text
  const h = harness({ client });
  const keys = new Map([["AB-1", false], ["AB-2", false]]);
  const { issues, halt } = await fetchIssues(/** @type {any} */ (h.deps), /** @type {any} */ (h.deps.auth()), keys);
  assert.equal(halt, false);
  assert.equal(issues.size, 0);
  assert.deepEqual(client.calls.map((c) => c.jql), ["key in (AB-1, AB-2)"]);
  assert.equal(h.session.notFound.has("AB-1"), false); // a URL miss is never negative-cached
  assert.equal(h.session.notFound.has("AB-2"), false);
});

test("a moved key in a batch reply is still asked alone and linked (9ud, fpag)", async () => {
  // OLD-1 moved to NEW-2: the batch reply holds only NEW-2, so the reply is not empty and OLD-1
  // must still get its own search.
  const client = fakeJira({
    respond: (jql) => ({ issues: [jql === "key = OLD-1" ? mkIssue("OLD-1") : mkIssue("NEW-2")] }),
  });
  const h = harness({ client, segs: textSegs("see OLD-1 and NEW-2 now") });
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.some((/** @type {any} */ c) => c.jql === "key = OLD-1"), true);
  assert.deepEqual(h.added.map((a) => a.key).sort(), ["NEW-2", "OLD-1"]);
});

test("a second key typed within the self-write TTL is converted, not swallowed (90c)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1"), mkIssue("CD-2")] });
  const h = harness({ client });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.replaced.length, 1);
  // The user types another key right away. The echo of our own write is over — the segments no
  // longer equal what we wrote, so this is a user edit again and Paste must run on it.
  h.setSegs([...h.replaced[0], { type: "text", text: " and CD-2" }]);
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.replaced.length, 2);
  assert.equal(h.replaced[1].filter((/** @type {any} */ s) => s.type === "linkobj").length, 2); // AB-1 and CD-2 both links
  assert.ok(h.added.some((a) => a.key === "CD-2"));
  // The guard was asked with the line's current segments — that comparison is the whole fix.
  const lastCall = h.isSelfWriteCalls.at(-1);
  assert.ok(lastCall && Array.isArray(lastCall[1]), "isSelfWrite must receive the current segments");
});

test("siteMismatchOf is the one site-mismatch formula (60w)", () => {
  // A token for a different site than the config disagrees…
  assert.equal(siteMismatchOf({ site: "other.atlassian.net", token: "tok" }, SITE), true);
  // …the same site agrees, and a raw or scheme-prefixed config site normalizes first.
  assert.equal(siteMismatchOf({ site: SITE, token: "tok" }, SITE), false);
  assert.equal(siteMismatchOf({ site: SITE, token: "tok" }, `https://${SITE}/`), false);
  // No token, no auth or no config site can never disagree.
  assert.equal(siteMismatchOf({ site: "other.atlassian.net", token: "" }, SITE), false);
  assert.equal(siteMismatchOf(null, SITE), false);
  assert.equal(siteMismatchOf({ site: "other.atlassian.net", token: "tok" }, ""), false);
});

test("the mismatch gate is computed live: a fixing Test opens it without reload (60w)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1")] });
  // The stored token belongs to another site — what Test connection without Save can produce.
  const h = harness({ client, auth: { site: "other.atlassian.net", token: "tok" }, cfg: { site: SITE, template: "%key% %summary%", level: "minimal", targets: [] } });
  h.deps.siteMismatch = () => siteMismatchOf(h.deps.auth(), SITE); // plugin.js wires exactly this live function
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.connects.length, 0); // the gate closes before any request
  assert.equal(h.replaced.length, 0);
  // The user Tests against the config's site: auth now agrees, and the same deps open the gate.
  h.setAuth({ site: SITE, token: "tok" });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.replaced.length, 1);
});

test("with an empty config site Paste sends no request and writes no link (4jr)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1")] });
  // Test connection without Save leaves cfg.site empty; a paste then used to write https:///browse/AB-1.
  const h = harness({ client, cfg: { site: "", template: "%key% %summary%", level: "minimal", targets: [] } });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.connects.length, 0); // no gateway request at all
  assert.equal(client.calls.length, 0);
  assert.equal(h.replaced.length, 0); // no segment write, so no https:///browse link can appear
  assert.equal(h.added.length, 0);
});

test("a 429 with Retry-After blocks the next paste for exactly that long (abw)", async () => {
  const client = gateway({ error: jiraErr("rate", 300_000) }); // a rate limit that says 300 s
  const h = harness({ client });
  const before = Date.now();
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.session.authHalt, false); // a rate limit is not an auth failure
  // The wait honours Retry-After through the shared owner (cooldownMs), clamped 60-600 s.
  assert.ok(h.session.localCooldownUntil >= before + 300_000 && h.session.localCooldownUntil <= Date.now() + 300_000, `expected ~+300 s, got ${h.session.localCooldownUntil - before} ms`);
  await runPaste(h.deps, "L1", 0); // inside the cooldown the gate closes before any request
  assert.equal(h.connects.length, 1);
  assert.equal(h.replaced.length, 0);
});

test("our own conversion write echoing back within the TTL triggers no second run (90c)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1")] });
  const h = harness({ client });
  await runPaste(h.deps, "L1", 0);
  await runPaste(h.deps, "L1", 0); // the lineitem.updated echo of our replaceSegments: unchanged segments
  assert.equal(h.replaced.length, 1); // suppressed by the self-write guard, no second write
  assert.equal(client.calls.length, 1);
});

test("a paste always fetches and never clears the links watermark (83r)", async () => {
  // Fresh: one search answers it — the round's own age still describes what was just fetched.
  const fresh = harness({ client: gateway({ issues: [mkIssue("AB-1")] }) });
  await runPaste(fresh.deps, "L1", 0);
  assert.equal(fresh.replaced.length, 1);
  assert.equal(fresh.wmCleared.length, 0);
  // Cached: the session copy can predate a change the links watermark already passed, so it is fetched again.
  const cached = harness({ client: gateway({ issues: [mkIssue("AB-1")] }) });
  cached.session.issueCache.set("AB-1", mkIssue("AB-1"));
  await runPaste(cached.deps, "L1", 0);
  assert.equal(cached.connects.length, 1);
  assert.equal(cached.wmCleared.length, 0);
});

test("a late 401 from a replaced token does not halt the device (F-21579abc7f)", async () => {
  // The client was built with the stored token; Test connection stores a new one before the 401 lands.
  const h = harness();
  h.deps.connect = async (/** @type {any} */ a) => {
    assert.equal(a.token, "tok");
    h.setAuth({ site: SITE, token: "tok-new", cloudId: "cloud-1" });
    return gateway({ error: jiraErr("auth") });
  };
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.session.authHalt, false); // the stored token is good; a stale 401 must not freeze it
  // Control: with the same token still stored, the same 401 halts.
  const h2 = harness();
  h2.deps.connect = async () => gateway({ error: jiraErr("auth") });
  await runPaste(h2.deps, "L1", 0);
  assert.equal(h2.session.authHalt, true);
});

test("a line with no key never pays for eligibleForPaste's record reads (F-1d98caff23)", async () => {
  const h = harness({ segs: textSegs("hello world and nothing else") });
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.eligibleCalls.length, 0); // no key on the line, no record reads at all
  assert.equal(h.connects.length, 0);
  const withKey = harness({ client: gateway({ issues: [mkIssue("AB-1")] }) });
  await runPaste(withKey.deps, "L1", 0);
  assert.deepEqual(withKey.eligibleCalls, ["L1"]); // a line that carries a key still pays for it
});
test("a paste cancelled before its write writes nothing (thymer-jira-by7.7)", async () => {
  // Clear token lands while the lookup runs: the fetched issue must not reach the line.
  const h = harness();
  h.deps.connect = async () => { h.setAuth(null); return gateway({ issues: [mkIssue("AB-1")] }); };
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.replaced.length, 0);
  assert.deepEqual(h.statuses, []);
});

test("a pasted issue URL is fetched even when its key is negative-cached (thymer-jira-22s.16)", async () => {
  const client = gateway({ issues: [mkIssue("AB-2")] });
  const h = harness({ client });
  h.session.notFound.set("AB-2", true);
  const auth = h.deps.auth();
  const { issues } = await fetchIssues(/** @type {any} */ (h.deps), /** @type {any} */ (auth), new Map([["AB-2", false]]));
  assert.equal(issues.has("AB-2"), true);
  assert.equal(client.calls.length, 1);
  // A line with the bare key and its URL is a URL paste: its miss is never negative-cached.
  const miss = harness({ client: gateway({ issues: [] }), segs: [{ type: "text", text: "CD-3 " }, { type: "link", text: `https://${SITE}/browse/CD-3` }] });
  await runPaste(miss.deps, "L1", 0);
  assert.equal(miss.session.notFound.has("CD-3"), false);
});

test("a token Jira already rejected costs no eligibility read (1o8)", async () => {
  const h = harness();
  h.session.notFound.set("AB-1", true);
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.eligibleCalls.length, 0);
});

test("a rejected bare key is asked again once its negative cache expires (fxaj)", async () => {
  let t = 1_000_000;
  const h = harness();
  h.session.notFound = expiring(NOT_FOUND_TTL_MS, () => t);
  h.session.notFound.set("AB-1", true);
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.eligibleCalls.length, 0); // still fresh: no read, no request
  t += NOT_FOUND_TTL_MS;
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.eligibleCalls.length, 1); // expired: the key is asked again (made after a typo, say)
});

test("a link whose index write was refused is reported on the status bar (1lq)", async () => {
  const h = harness({ client: gateway({ issues: [mkIssue("AB-1")] }) });
  const store = h.deps.store();
  store.lines.add = async () => false;
  h.deps.store = () => store;
  await runPaste(h.deps, "L1", 0);
  assert.equal(h.replaced.length, 1, "the link itself was written");
  assert.equal(h.statuses.length, 1);
  assert.equal(h.statuses[0], "Jira: 1 link(s) were written but will not update — delete them and paste again.");
});

test("a paste of three keys asks Jira in one key-in search (sox0)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1"), mkIssue("AB-2"), mkIssue("AB-3")] });
  const h = harness({ client });
  const keys = new Map([["AB-1", true], ["AB-2", true], ["AB-3", true]]);
  const { issues, halt } = await fetchIssues(/** @type {any} */ (h.deps), /** @type {any} */ (h.deps.auth()), keys);
  assert.equal(halt, false);
  assert.deepEqual(client.calls.map((c) => c.jql), ["key in (AB-1, AB-2, AB-3)"]);
  assert.deepEqual([...issues.keys()], ["AB-1", "AB-2", "AB-3"]);
  assert.equal(h.session.issueCache.size, 3);
});

test("one bad key among three still resolves the others and is negative-cached (sox0)", async () => {
  const client = gateway({ issues: [mkIssue("AB-1"), mkIssue("AB-2")], badKeys: ["BAD-3"] });
  const h = harness({ client });
  const keys = new Map([["AB-1", true], ["AB-2", true], ["BAD-3", true]]);
  const { issues, halt } = await fetchIssues(/** @type {any} */ (h.deps), /** @type {any} */ (h.deps.auth()), keys);
  assert.equal(halt, false);
  assert.deepEqual([...issues.keys()], ["AB-1", "AB-2"]);
  assert.equal(h.session.notFound.has("BAD-3"), true);
  assert.equal(h.session.notFound.has("AB-1"), false);
  assert.deepEqual(client.calls.map((c) => c.jql), ["key in (AB-1, AB-2, BAD-3)", "key in (AB-1, AB-2)", "key = BAD-3"]);
});

test("the paste fetch asks for the minimal level of the configured field sets (kvl7.22)", async () => {
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "labels", name: "Labels" }], extended: [], complete: [] };
  const client = gateway({ issues: [mkIssue("AB-1")] });
  const h = harness({ client, cfg: { site: SITE, template: "%key% %summary%", level: "minimal", targets: [], fields } });
  await runPaste(h.deps, "L1", 0);
  assert.deepEqual(client.calls[0].fields, ["summary", "labels", "updated"]);
});

test("a halted Paste asks again once another instance stored a new token (h4ea)", async () => {
  let token = "tok-1";
  const client = gateway({ error: jiraErr("auth") });
  const h = harness({ client });
  h.deps.auth = () => ({ site: SITE, token, cloudId: "cloud-1" });
  await runPaste(h.deps, "L1", 0);
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.length, 1);
  h.session.notFound.set("AB-1", true);
  token = "tok-2";
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.length, 2);
});

test("a copied link pastes back as one link with one index entry (ahz0)", async () => {
  const url = `https://${SITE}/browse/AB-1`;
  const client = gateway({ issues: [mkIssue("AB-1")] });
  const h = harness({ client, segs: [{ type: "text", text: "[AB-1 title](" }, { type: "link", text: `${url})` }, { type: "text", text: "tail" }] });
  h.session.notFound.set("AB-1", true); // the title key counts as the URL, not as bare text
  await runPaste(h.deps, "L1", 0);
  assert.equal(client.calls.length, 1);
  assert.equal(h.replaced.length, 1);
  assert.deepEqual(h.replaced[0].map((s) => s.type), ["linkobj", "text"]);
  assert.equal(h.replaced[0][0].text.link, url);
  assert.deepEqual(h.added.map((a) => a.key), ["AB-1"]);
});
