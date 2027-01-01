// @ts-check
// Unit tests for the pure rules in src/issue.js (task 3 subset: normalizeSite, redact,
// unknownTokens, render, linkTitle; task 4: keysOf, fieldsFor, browseUrl, linkify).
// No SDK, no fetch, no clock. node --test.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isIssueKey, normalizeSite, redact, unknownTokens, render, linkTitle, keysOf, fieldsFor, browseUrl, linkify, formatJqlTime, withUpdatedFilter, owned, plan, readStamp, resolveLevel, makeTarget, highestLevel, levelFields, fieldText, fieldsMd, stale, DEFAULT_FIELDS, toMarkdown, formatComments, resultSegments, tableColumns, tableSignature, resultTable } from "../src/issue.js";

/** A full-field issue for the render tests (shape of a P0.7 fixture). */
const ISSUE = {
  key: "DEMOPL-4733",
  fields: {
    summary: "Login button overlaps the banner",
    status: { name: "In Progress", statusCategory: { name: "In progress" } },
    issuetype: { name: "Bug" },
    assignee: { displayName: "Ada Lovelace" },
    reporter: { displayName: "Grace Hopper" },
    priority: { name: "High" },
    resolution: { name: "Done" },
    fixVersions: [{ name: "1.4" }, { name: "2.0" }],
  },
};

test("normalizeSite strips scheme, path and trailing slash", () => {
  assert.equal(normalizeSite("https://exampleco.atlassian.net/"), "exampleco.atlassian.net");
  assert.equal(normalizeSite("http://exampleco.atlassian.net"), "exampleco.atlassian.net");
  assert.equal(normalizeSite("exampleco.atlassian.net"), "exampleco.atlassian.net");
  assert.equal(normalizeSite("https://Exampleco.AtlasSian.NET/browse/DEMOPL-1"), "exampleco.atlassian.net");
  assert.equal(normalizeSite("exampleco.atlassian.net/some/path/?q=1#frag"), "exampleco.atlassian.net");
  assert.equal(normalizeSite(""), "");
});

test("redact removes every occurrence of the token and passes an empty token through", () => {
  const out = redact("Bearer abc123 failed for abc123 at the gateway", "abc123");
  assert.ok(!out.includes("abc123"));
  assert.ok(out.includes("***"));
  assert.equal(redact("plain message", ""), "plain message");
  assert.equal(redact("plain message", undefined), "plain message");
});

test("unknownTokens lists only the unknown %...% tokens, case-insensitively against the table", () => {
  assert.deepEqual(unknownTokens("%key% %summary% (%status%)"), []);
  assert.deepEqual(unknownTokens("%KEY% %StatusCategory% %fixversion%"), []); // known tokens in any case
  assert.deepEqual(unknownTokens("%key% %bogus% and %nope% again, %bogus% twice"), ["%bogus%", "%nope%"]);
  assert.deepEqual(unknownTokens(""), []);
});

test("render fills every token of the table", () => {
  const template = "%key% %summary% (%status%) [%statuscategory%] <%issuetype%> @%assignee% r:%reporter% p:%priority% res:%resolution% fix:%fixversion%";
  assert.equal(
    render(template, ISSUE),
    "DEMOPL-4733 Login button overlaps the banner (In Progress) [In progress] <Bug> @Ada Lovelace r:Grace Hopper p:High res:Done fix:1.4, 2.0",
  );
});

test("render matches tokens case-insensitively", () => {
  assert.equal(render("%Key% %SUMMARY% %StatusCategory%", ISSUE), "DEMOPL-4733 Login button overlaps the banner In progress");
});

test("render shows an empty field as nothing and an unknown token as itself", () => {
  assert.equal(render("[%key%][%summary%]", { key: "A-1", fields: {} }), "[A-1][]");
  assert.equal(render("%nope% %key%", ISSUE), "%nope% DEMOPL-4733");
  assert.equal(render("%fixversion%", { key: "A-1", fields: { fixVersions: [] } }), "");
});

test("linkTitle renders the template with line breaks replaced by spaces", () => {
  const issue = { key: "A-1", fields: { summary: "first\r\nsecond\nthird" } };
  assert.equal(linkTitle(issue, "%key% %summary%"), "A-1 first second third");
});

test("linkTitle marks a real '(not found)' summary so it never matches the missing-ticket mark (jhk.31)", () => {
  const issue = { key: "A-1", fields: { summary: "deploy failed (not found)" } };
  const title = linkTitle(issue, "%key% %summary%");
  assert.ok(!title.endsWith(" (not found)"), `a real summary still reads as the mark: ${JSON.stringify(title)}`);
  assert.ok(title.endsWith("\u200b"));
});

// ---------------------------------------------------------------- keysOf (task 4)

const SITE = "exampleco.atlassian.net";

test("keysOf leaves a key inside a URL written as plain text alone (jjq0)", () => {
  assert.deepEqual(keysOf({ type: "text", text: "see https://other.atlassian.net/browse/ABC-1 now" }, SITE), []);
  assert.deepEqual(keysOf({ type: "text", text: "ABC-1 and https://y.test/browse/DEF-2" }, SITE), [{ key: "ABC-1", start: 0, end: 5 }]);
});

test("keysOf finds every bare key in a text segment, with offsets", () => {
  assert.deepEqual(keysOf({ type: "text", text: "see PROJ-123 and DEMOPL-4733 done" }, SITE), [
    { key: "PROJ-123", start: 4, end: 12 },
    { key: "DEMOPL-4733", start: 17, end: 28 },
  ]);
});

test("keysOf finds a key at the start and at the end of a text segment", () => {
  assert.deepEqual(keysOf({ type: "text", text: "PROJ-1 at the start" }, SITE), [{ key: "PROJ-1", start: 0, end: 6 }]);
  assert.deepEqual(keysOf({ type: "text", text: "ends with PROJ-123" }, SITE), [{ key: "PROJ-123", start: 10, end: 18 }]);
});

test("keysOf skips a key glued to a letter, and keeps a key next to punctuation or Japanese text (hkv2)", () => {
  /** @param {string} text */
  const keysIn = (text) => keysOf({ type: "text", text }, SITE).map((k) => k.key);
  for (const text of ["iOS-17", "macOS-15", "ABC-1st", "überAB-12"]) {
    assert.deepEqual(keysIn(text), [], `a word glued to a letter gives no key: ${text}`);
  }
  for (const text of ["(ABC-1)", "ABC-1,", "ABC-1.", "詳細はABC-1を確認"]) {
    assert.deepEqual(keysIn(text), ["ABC-1"], `a key next to punctuation or Japanese text: ${text}`);
  }
});

test("keysOf ignores hyphenated identifiers and lower-case keys", () => {
  assert.deepEqual(keysOf({ type: "text", text: "CVE-2024-12345 and PROJ-123-branch and proj-123" }, SITE), []);
});

test("keysOf reads the key from a link URL of the configured site, with query or fragment", () => {
  assert.deepEqual(keysOf({ type: "link", text: `https://${SITE}/browse/DEMOPL-4733` }, SITE), [{ key: "DEMOPL-4733", start: 0, end: 0 }]);
  assert.deepEqual(keysOf({ type: "link", text: `https://${SITE}/browse/PROJ-9?jql=key%20%3D%20PROJ-9` }, SITE), [{ key: "PROJ-9", start: 0, end: 0 }]);
  assert.deepEqual(keysOf({ type: "link", text: `https://${SITE}/browse/PROJ-9#comment-123` }, SITE), [{ key: "PROJ-9", start: 0, end: 0 }]);
});

test("keysOf reads the key from a linkobj URL of the configured site", () => {
  assert.deepEqual(keysOf({ type: "linkobj", text: { link: `https://${SITE}/browse/PROJ-9`, title: "a title" } }, SITE), [{ key: "PROJ-9", start: 0, end: 0 }]);
});

test("keysOf ignores a URL of another site, and every URL when the site is empty", () => {
  assert.deepEqual(keysOf({ type: "link", text: "https://other.atlassian.net/browse/DEMOPL-1" }, SITE), []);
  assert.deepEqual(keysOf({ type: "linkobj", text: { link: `https://${SITE}/browse/PROJ-9`, title: "t" } }, ""), []);
  // bare keys in a text segment do not need a site
  assert.deepEqual(keysOf({ type: "text", text: "PROJ-123" }, ""), [{ key: "PROJ-123", start: 0, end: 8 }]);
});

test("keysOf ignores a lower-case key in a URL and other segment types", () => {
  assert.deepEqual(keysOf({ type: "link", text: `https://${SITE}/browse/demopl-4733` }, SITE), []);
  assert.deepEqual(keysOf({ type: "bold", text: "PROJ-123" }, SITE), []);
});

// ---------------------------------------------------------------- fieldsFor (task 4)

test("fieldsFor lists the fixed fields of each level plus updated", () => {
  assert.deepEqual(fieldsFor("minimal", ""), ["summary", "status", "updated"]);
  assert.deepEqual(fieldsFor("extended", ""), ["summary", "status", "priority", "assignee", "description", "updated"]);
  assert.deepEqual(fieldsFor("complete", ""), ["summary", "status", "priority", "assignee", "description", "comment", "updated"]);
});

test("fieldsFor maps known template tokens and excludes %key%", () => {
  // %fixversion% fetches fixVersions; %statuscategory% collapses onto status; %assignee% is
  // added to minimal even though the level does not require it
  assert.deepEqual(fieldsFor("minimal", "%key% %fixversion% %STATUSCATEGORY% %assignee%"), ["summary", "status", "fixVersions", "assignee", "updated"]);
  // extended already requires summary and status; duplicates are kept once
  assert.deepEqual(fieldsFor("extended", "%summary% (%status%) %reporter%"), ["summary", "status", "priority", "assignee", "description", "reporter", "updated"]);
});

test("fieldsFor ignores unknown tokens", () => {
  assert.deepEqual(fieldsFor("minimal", "%key% %bogus% %nope%"), ["summary", "status", "updated"]);
});

// ---------------------------------------------------------------- linkify (review F12)

test("browseUrl is the one linkobj URL shape", () => {
  assert.equal(browseUrl("exampleco.atlassian.net", "PROJ-9"), "https://exampleco.atlassian.net/browse/PROJ-9");
  assert.equal(browseUrl("https://Exampleco.AtlasSian.NET/some/path", "DEMOPL-1"), "https://exampleco.atlassian.net/browse/DEMOPL-1");
});

test("linkify replaces whole link segments and splits text around resolved keys only", () => {
  const issues = new Map([["PROJ-123", { key: "PROJ-123", fields: { summary: "Bug" } }]]);
  const out = linkify(
    [
      { type: "text", text: "A-1 fix PROJ-123 and B-2" },
      { type: "link", text: "https://site.atlassian.net/browse/OTHER-1" }, // unresolved URL: stays
      { type: "linkobj", text: { link: "https://x/browse/A-1", title: "kept" } }, // never touched
      { type: "bold", text: "PROJ-123" }, // not a paste target
    ],
    "site.atlassian.net",
    "%key% %summary%",
    issues,
  );
  assert.deepEqual(out.segments, [
    { type: "text", text: "A-1 fix " },
    { type: "linkobj", text: { link: "https://site.atlassian.net/browse/PROJ-123", title: "PROJ-123 Bug" } },
    { type: "text", text: " and B-2" },
    { type: "link", text: "https://site.atlassian.net/browse/OTHER-1" },
    { type: "linkobj", text: { link: "https://x/browse/A-1", title: "kept" } },
    { type: "bold", text: "PROJ-123" },
  ]);
  assert.deepEqual([...out.converted.entries()], [["PROJ-123", "PROJ-123 Bug"]]);
});

test("linkify converts a resolved link segment whole and leaves an empty site unconverted", () => {
  const issues = new Map([["PROJ-9", { key: "PROJ-9", fields: {} }]]);
  const out = linkify([{ type: "link", text: "https://site.atlassian.net/browse/PROJ-9?jql=x" }], "site.atlassian.net", "%key%", issues);
  assert.deepEqual(out.segments, [{ type: "linkobj", text: { link: "https://site.atlassian.net/browse/PROJ-9", title: "PROJ-9" } }]);
  assert.deepEqual([...out.converted.keys()], ["PROJ-9"]);
  const none = linkify([{ type: "link", text: "https://site.atlassian.net/browse/PROJ-9" }], "", "%key%", issues);
  assert.equal(none.converted.size, 0); // an empty site skips every URL match
});

// ---------------------------------------------------------------- JQL time and filter (task 5)

test("formatJqlTime renders YYYY-MM-DD HH:mm in the given zone", () => {
  const zulu = Date.parse("2026-12-15T18:30:00Z");
  assert.equal(formatJqlTime(zulu, "UTC"), "2026-12-15 18:30");
  assert.equal(formatJqlTime(zulu, "Europe/Berlin"), "2026-12-15 19:30"); // winter offset +1
});

test("formatJqlTime uses hourCycle h23 so midnight is 00, never 24", () => {
  assert.equal(formatJqlTime(Date.parse("2026-06-01T00:05:00Z"), "UTC"), "2026-06-01 00:05");
});

test("formatJqlTime falls back to UTC on an unusable zone", () => {
  const zulu = Date.parse("2026-12-15T18:30:00Z");
  assert.equal(formatJqlTime(zulu, "Not/AZone"), formatJqlTime(zulu, "UTC"));
});

test("withUpdatedFilter leaves the JQL unchanged when since is null", () => {
  assert.equal(withUpdatedFilter("project = PROJ ORDER BY updated DESC", null), "project = PROJ ORDER BY updated DESC");
});

test("withUpdatedFilter wraps the query and appends the updated filter", () => {
  assert.equal(withUpdatedFilter("project = PROJ", "2026-12-15 18:30"), '(project = PROJ) AND updated >= "2026-12-15 18:30"');
});

test("withUpdatedFilter omits the wrapper for an empty query", () => {
  assert.equal(withUpdatedFilter("", "2026-12-15 18:30"), 'updated >= "2026-12-15 18:30"');
  assert.equal(withUpdatedFilter("   ", "2026-12-15 18:30"), 'updated >= "2026-12-15 18:30"');
});

test("withUpdatedFilter preserves a trailing ORDER BY, in any case", () => {
  assert.equal(
    withUpdatedFilter("project = PROJ order by updated DESC", "2026-12-15 18:30"),
    '(project = PROJ) AND updated >= "2026-12-15 18:30" order by updated DESC',
  );
  assert.equal(
    withUpdatedFilter("sprint in openSprints() Order By assignee", "t"),
    '(sprint in openSprints()) AND updated >= "t" Order By assignee',
  );
});

test("withUpdatedFilter does not split an ORDER BY inside a quoted string", () => {
  assert.equal(
    withUpdatedFilter('summary ~ "order by now"', "2026-12-15 18:30"),
    '(summary ~ "order by now") AND updated >= "2026-12-15 18:30"',
  );
  // and a real trailing clause after one still splits
  assert.equal(
    withUpdatedFilter('summary ~ "order by now" ORDER BY key', "t"),
    '(summary ~ "order by now") AND updated >= "t" ORDER BY key',
  );
});

test("withUpdatedFilter finds an ORDER BY split by repeated whitespace (jhk.27)", () => {
  assert.equal(
    withUpdatedFilter("project = A ORDER  BY key", "t"),
    '(project = A) AND updated >= "t" ORDER  BY key',
  );
});

test("withUpdatedFilter skips an escaped quote inside a quoted string (jhk.27)", () => {
  assert.equal(
    withUpdatedFilter('summary ~ "say \\"order by\\" now" ORDER BY key', "t"),
    '(summary ~ "say \\"order by\\" now") AND updated >= "t" ORDER BY key',
  );
});

// ---------------------------------------------------------------- owned / plan (task 5)

const FULL = {
  key: "A-1",
  fields: {
    summary: "S",
    status: { name: "To Do" },
    priority: { name: "High" },
    assignee: { displayName: "Ada" },
    description: { type: "doc", content: [] },
    comment: { comments: [{ id: "1" }] },
  },
};

test("owned hashes the level-owned values deterministically", () => {
  const a = owned("minimal", FULL);
  assert.match(a.hash, /^[0-9a-f]{8}$/);
  // Same values in a different property order hash identically (recursive key sort).
  const reordered = { fields: { status: { name: "To Do" }, summary: "S" }, key: "A-1" };
  assert.equal(owned("minimal", reordered).hash, a.hash);
  // A changed owned value changes the hash.
  assert.notEqual(owned("minimal", { ...FULL, fields: { ...FULL.fields, summary: "T" } }).hash, a.hash);
});

test("owned holds the title at every level (kvl7.22)", () => {
  assert.equal(owned("minimal", FULL).summary, "S");
  assert.equal(owned("extended", FULL).summary, "S");
  assert.equal(owned("complete", FULL).summary, "S");
});

test("owned keeps missing structured values as null, never as empty strings", () => {
  const empty = { key: "A-1", fields: {} };
  // null and [] hash differently, so a ticket that gained its first comment updates
  assert.notEqual(
    owned("complete", empty).hash,
    owned("complete", { key: "A-1", fields: { comment: { comments: [] } } }).hash,
  );
});

test("plan classifies skip, update and create", () => {
  const iss1 = { key: "A-1", fields: { summary: "one", status: { name: "To Do" } } };
  const o1 = owned("minimal", iss1);
  const rows = [
    { key: "A-1", ...readStamp(o1.stamp) }, // skip: hash equal and not stale
    { key: "B-2", hash: "deadbeef" },
  ];
  const out = plan([iss1, { key: "C-3", fields: {} }], rows, "minimal");
  assert.deepEqual(out.map((/** @type {any} */ p) => [p.key, p.action]), [["A-1", "skip"], ["C-3", "create"]]);
  const upd = plan([{ key: "B-2", fields: { summary: "two", status: { name: "Done" } } }], rows, "minimal");
  assert.equal(upd[0].action, "update");
  assert.equal(upd[0].owned.hash, owned("minimal", upd[0].issue).hash);
});

test("resolveLevel turns default into the config level read now and keeps an explicit level (kvl7.8)", () => {
  assert.equal(resolveLevel({ level: "default" }, { level: "extended" }), "extended");
  assert.equal(resolveLevel({ level: "complete" }, { level: "minimal" }), "complete");
  assert.equal(resolveLevel({ level: "minimal" }, { level: "complete" }), "minimal");
});


// ---------------------------------------------------------------- ADF-to-Markdown (task 6)

/** Wraps content nodes in a doc. */
const adf = (/** @type {...any} */ ...content) => ({ type: "doc", version: 1, content });
/** @param {string} t @param {any} [marks] */
const text = (t, marks) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });
const para = (/** @type {...any} */ ...content) => ({ type: "paragraph", content });

test("toMarkdown converts paragraphs, headings and rules", () => {
  assert.equal(toMarkdown(adf(para(text("hello world")))), "hello world");
  for (let level = 1; level <= 6; level++) {
    assert.equal(toMarkdown(adf({ type: "heading", attrs: { level }, content: [text(`h${level}`)] })), `${"#".repeat(level)} h${level}`);
  }
  assert.equal(toMarkdown(adf({ type: "rule" })), "---");
});

test("toMarkdown renders a hard break as a line break inside the paragraph", () => {
  assert.equal(toMarkdown(adf(para(text("a"), { type: "hardBreak" }, text("b")))), "a\nb");
});

test("a code block or second block inside a list item stays inside the entry (jhk.7)", () => {
  const code = { type: "codeBlock", attrs: {}, content: [text("let x = 1")] };
  const withCode = { type: "listItem", content: [para(text("intro")), code] };
  // The closing fence carries the marker indent too, or CommonMark reads it as a new block.
  assert.equal(toMarkdown(adf({ type: "bulletList", content: [withCode] })), "- intro\n  ```\n  let x = 1\n  ```");
  const twoParas = { type: "listItem", content: [para(text("one")), para(text("two"))] };
  assert.equal(toMarkdown(adf({ type: "bulletList", content: [twoParas] })), "- one\n  two");
});

test("a nested list indents two spaces under its parent item (jhk.7, kvt)", () => {
  const parent = { type: "listItem", content: [para(text("parent")), { type: "bulletList", content: [{ type: "listItem", content: [para(text("child"))] }] }] };
  assert.equal(toMarkdown(adf({ type: "bulletList", content: [parent] })), "- parent\n  - child");
  const ordered = { type: "listItem", content: [para(text("first")), { type: "orderedList", content: [{ type: "listItem", content: [para(text("sub"))] }] }] };
  assert.equal(toMarkdown(adf({ type: "orderedList", content: [ordered] })), "1. first\n  1. sub"); // 3 spaces: the "1. " marker width
});

test("capMarkdown closes an indented open fence at the same indent (jhk.7)", () => {
  const code = { type: "codeBlock", attrs: {}, content: [text("y".repeat(12_000))] };
  const item = { type: "listItem", content: [para(text("x".repeat(9_900))), code] };
  const out = toMarkdown(adf({ type: "bulletList", content: [item] }));
  assert.ok(out.length <= 10_000, `length ${out.length}`);
  assert.ok(out.endsWith("  ```\n… [truncated, see Jira]"), `tail: …${out.slice(-40)}`);
});

test("toMarkdown renders bullet and ordered lists with two-space nesting", () => {
  const bullets = adf({
    type: "bulletList",
    content: [
      { type: "listItem", content: [para(text("one"))] },
      { type: "listItem", content: [para(text("two")), { type: "bulletList", content: [{ type: "listItem", content: [para(text("nested"))] }] }] },
    ],
  });
  assert.equal(toMarkdown(bullets), "- one\n- two\n  - nested");
  const ordered = adf({ type: "orderedList", content: [{ type: "listItem", content: [para(text("first"))] }, { type: "listItem", content: [para(text("second"))] }] });
  assert.equal(toMarkdown(ordered), "1. first\n1. second");
});

test("toMarkdown fences code blocks with the language and never escapes their text", () => {
  const block = { type: "codeBlock", attrs: { language: "js" }, content: [text("const a = b * c; // _[x]_")] };
  assert.equal(toMarkdown(adf(block)), "```js\nconst a = b * c; // _[x]_\n```");
});

test("toMarkdown prefixes blockquotes", () => {
  const quote = { type: "blockquote", content: [para(text("quoted *text*")), para(text("second"))] };
  assert.equal(toMarkdown(adf(quote)), "> quoted \\*text\\*\n> second");
});

test("toMarkdown gives each text run one style and escapes plain text once (0mo)", () => {
  const strong = text("bold", [{ type: "strong" }]);
  const em = text("italic", [{ type: "em" }]);
  const code = text("code", [{ type: "code" }]);
  const strike = text("gone", [{ type: "strike" }]);
  const link = text("site", [{ type: "link", attrs: { href: "https://x.dev/a" } }]);
  assert.equal(toMarkdown(adf(para(strong, text(" "), em, text(" "), code, text(" "), strike, text(" "), link))), "**bold** _italic_ `code` gone [site](https://x.dev/a)");
  // code wins over every other mark: Thymer shows one style per segment
  assert.equal(toMarkdown(adf(para(text("bs", [{ type: "strong" }, { type: "code" }])))), "`bs`");
  // a backtick inside inline code needs the double-backtick fence
  assert.equal(toMarkdown(adf(para(text("a`b", [{ type: "code" }])))), "``a`b``");
  // plain text is escaped once; link hrefs are not
  assert.equal(toMarkdown(adf(para(text("*_[]<>#|~ are safe")))), "\\*\\_\\[\\]\\<\\>\\#\\|\\~ are safe");
});

test("link targets percent-encode whitespace with full escapes and safe parens (jhk.28)", () => {
  const tabbed = text("site", [{ type: "link", attrs: { href: "https://x.dev/a\tb\nc" } }]);
  assert.equal(toMarkdown(adf(para(tabbed))), "[site](https://x.dev/a%09b%0Ac)");
  const parened = text("site", [{ type: "link", attrs: { href: "https://x.dev/a(1)" } }]);
  assert.equal(toMarkdown(adf(para(parened))), "[site](https://x.dev/a%281%29)");
});

test("markText keeps edge spaces outside emphasis markers (jhk.29)", () => {
  assert.equal(toMarkdown(adf(para(text("Note: ", [{ type: "strong" }])))), "**Note:** ");
  // whitespace-only text carries no marker at all (not first: a paragraph drops its leading indent, by7.11)
  assert.equal(toMarkdown(adf(para(text("a"), text("  ", [{ type: "em" }])))), "a  ");
});

test("toMarkdown never leaves a lone surrogate where the cut lands (jhk.30)", () => {
  // The cut sits at MD_CAP - (note length + 1); an emoji straddling it would split in two.
  const note = "… [truncated, see Jira]";
  const cut = 10_000 - note.length - 1;
  const body = "x".repeat(cut - 1) + "\u{1F600}" + "y".repeat(20_000);
  const out = toMarkdown(adf(para(text(body))));
  // out.isWellFormed() would say the same, but the checked lib predates es2024.
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), "the truncated output holds a lone surrogate");
  assert.ok(out.endsWith(note));
});

test("toMarkdown renders mention, emoji and status as their text", () => {
  assert.equal(toMarkdown(adf(para({ type: "mention", attrs: { text: "Ada L" } }, text(" wrote "), { type: "emoji", attrs: { text: ":smile:" } }, text(" and "), { type: "status", attrs: { text: "Done" } }))), "Ada L wrote :smile: and Done");
});

test("toMarkdown renders a date node as its UTC day", () => {
  const date = { type: "date", attrs: { timestamp: Date.parse("2026-03-04T23:59:00Z") } };
  assert.equal(toMarkdown(adf(para(text("due "), date))), "due 2026-03-04");
});

test("toMarkdown renders cards as [url](url) and attachments once per mediaSingle", () => {
  assert.equal(toMarkdown(adf(para({ type: "inlineCard", attrs: { url: "https://x.dev/f" } }))), "[https://x.dev/f](https://x.dev/f)");
  const group = { type: "mediaGroup", content: [{ type: "mediaSingle", content: [{ type: "media", attrs: { id: "1" } }] }, { type: "mediaSingle", content: [{ type: "media", attrs: { id: "2" } }] }] };
  assert.equal(toMarkdown(adf(group)), "[attachment: see Jira]\n[attachment: see Jira]");
  const one = { type: "mediaSingle", content: [{ type: "media", attrs: { id: "1" } }, { type: "media", attrs: { id: "2" } }] };
  assert.equal(toMarkdown(adf(one)), "[attachment: see Jira]");
});

const cell = (/** @type {...any} */ ...content) => ({ type: "tableCell", content });
const th = (/** @type {...any} */ ...content) => ({ type: "tableHeader", content });
const row = (/** @type {...any} */ ...content) => ({ type: "tableRow", content });
const table = (/** @type {...any} */ ...content) => ({ type: "table", content });
/** A one-column table cell holding a paragraph of `t`. */
const td = (/** @type {string} */ t, /** @type {any} */ attrs = undefined) => ({ ...cell(para(text(t))), ...(attrs ? { attrs } : {}) });

test("toMarkdown writes a table as GFM, the first row as its header (h5tq)", () => {
  assert.equal(toMarkdown(adf(table(row(th(para(text("h1"))), th(para(text("h2")))), row(td("a"), td("b"))))), "| h1 | h2 |\n| --- | --- |\n| a | b |");
  assert.equal(toMarkdown(adf(table(row(td("a")), row(td("b"))))), "| a |\n| --- |\n| b |", "no header cells");
});

/** The body cell of a one-column table whose only data cell holds `content`. */
const inCell = (/** @type {...any} */ ...content) => toMarkdown(adf(table(row(th(para(text("h")))), row(cell(...content))))).split("\n").slice(2).join("\n").replace(/^\| (.*) \|$/, "$1");

test("a cell joins its text blocks and line breaks with a slash, without block syntax (h5tq)", () => {
  assert.equal(inCell(para(text("a")), para(text("b"), { type: "hardBreak" }, text("c"))), "a / b / c");
  const item = (/** @type {string} */ t) => ({ type: "listItem", content: [para(text(t))] });
  assert.equal(inCell({ type: "bulletList", content: [item("one"), item("two")] }), "one / two");
  assert.equal(inCell({ type: "codeBlock", attrs: { language: "js" }, content: [text("x = 1\ny = 2")] }), "x = 1 / y = 2");
  assert.equal(inCell({ type: "heading", attrs: { level: 2 }, content: [text("T")] }, para()), "T");
  assert.equal(inCell(para()), "", "an empty cell");
});

test("a cell keeps the pointer of a node without text (h5tq)", () => {
  assert.equal(inCell(para(text("a")), { type: "mediaSingle", content: [{ type: "media", attrs: { id: "1" } }] }), "a / [attachment: see Jira]");
  assert.equal(inCell({ type: "mediaGroup", content: [{ type: "media" }, { type: "media" }] }), "[attachment: see Jira] / [attachment: see Jira]");
  assert.equal(inCell({ type: "extension" }), "[see Jira]");
  assert.equal(inCell(para({ type: "mysteryNode" })), "[see Jira]");
  assert.equal(inCell({ type: "blockCard", attrs: { url: "https://x.dev/f" } }, para(text("t"))), "[https://x.dev/f](https://x.dev/f) / t");
});

test("an empty code block, heading or rule in a cell gives no text and no slash, an unknown empty node keeps its pointer (ldfn)", () => {
  for (const node of [{ type: "codeBlock" }, { type: "codeBlock", attrs: { language: "js" }, content: [] }, { type: "heading", attrs: { level: 2 } }, { type: "rule" }]) {
    assert.equal(inCell(node), "", node.type);
    assert.equal(inCell(para(text("a")), node, para(text("b"))), "a / b", node.type);
  }
  assert.equal(inCell({ type: "mysteryNode", content: [] }), "[see Jira]");
});

test("a cell of dashes or a list marker is escaped like any block text (h5tq)", () => {
  assert.equal(inCell(para(text("---"))), "\\---");
  assert.equal(inCell(para(text("1. x"))), "1\\. x");
});

test("a pipe never splits a cell: in text, inline code and a link target (h5tq)", () => {
  const code = (/** @type {string} */ t) => para(text(t, [{ type: "code" }]));
  assert.equal(inCell(para(text("a|b"))), "a\\|b");
  assert.equal(inCell(code("a|b")), "`a\\|b`");
  // the importer reads 2k+1 backslashes before a pipe in code as k backslashes and the pipe
  assert.equal(inCell(code("x\\|y")), "`x\\\\\\|y`");
  assert.equal(inCell(para(text("l", [{ type: "link", attrs: { href: "https://x.dev/a|b" } }]))), "[l](https://x.dev/a%7Cb)");
  assert.equal(toMarkdown(adf(code("a|b"))), "`a|b`", "outside a table inline code stays as written");
});

test("colspan and rowspan keep every row at the same column count (h5tq)", () => {
  const body = (/** @type {any[]} */ ...rows) => toMarkdown(adf(table(...rows))).split("\n").filter((_, i) => i !== 1);
  assert.deepEqual(body(row(td("a", { colspan: 2 }), td("b")), row(td("c"), td("d"), td("e"))), ["| a |  | b |", "| c | d | e |"]);
  assert.deepEqual(body(row(td("a", { rowspan: 3 }), td("b"), td("c", { rowspan: 2 })), row(td("d")), row(td("e"), td("f"))), ["| a | b | c |", "|  | d |  |", "|  | e | f |"]);
  assert.deepEqual(body(row(td("a"), td("b", { colspan: 2, rowspan: 2 })), row(td("c"))), ["| a | b |  |", "| c |  |  |"]);
  assert.deepEqual(body(row(td("a")), row(td("b"), td("c"))), ["| a |  |", "| b | c |"], "a short row is padded");
});

test("a table over 200 rows keeps 200 and a blank line before the note (h5tq)", () => {
  const rows = (/** @type {number} */ n) => table(...Array.from({ length: n }, (_, i) => row(td(`r${i}`))));
  assert.ok(toMarkdown(adf(rows(200))).endsWith("| r199 |"), "200 rows fit, with no note");
  const out = toMarkdown(adf(rows(201)));
  assert.ok(out.endsWith("| r199 |\n\n… [truncated, see Jira]"), out.slice(-60));
  assert.equal(out.split("\n").filter((l) => l.startsWith("|")).length, 201, "200 rows and the delimiter");
});

test("the size cap cuts a table back to its last full row, a blank line before the note (h5tq)", () => {
  const row100 = row(td("x".repeat(96))); // "| " + 96 + " |" is 100 characters
  const big = table(...Array(150).fill(row100));
  // Every offset of the cut inside a row, the row ends included.
  for (let pad = 1; pad <= 102; pad++) {
    const out = toMarkdown(adf(para(text("p".repeat(pad))), big));
    assert.ok(out.length <= 10_000, `pad ${pad}: ${out.length}`);
    assert.ok(out.endsWith("x |\n\n… [truncated, see Jira]"), `pad ${pad}: ${out.slice(-40)}`);
    assert.ok(out.split("\n").slice(2, -2).every((l) => l.length === 100 || /^\| -/.test(l)), `pad ${pad}: a partial row`);
  }
});

test("the size cap drops a table when not one data row fits (h5tq)", () => {
  const t = table(row(th(para(text("head")))), row(td("y".repeat(200))));
  const note = "… [truncated, see Jira]";
  // The cut lands in the data row, in the delimiter, in the header, and right after the first pipe.
  for (const room of [100, 30, 10, 1]) {
    const lead = "p".repeat(10_000 - note.length - 1 - room - 2);
    const out = toMarkdown(adf(para(text(lead)), t));
    assert.ok(out === `${lead}\n${note}`, `room ${room}: ${out.slice(-60)}`);
  }
  assert.equal(toMarkdown(adf(table(row(td("y".repeat(20_000)))))), note, "a table with nothing before it");
});

test("the row rule leaves pipe lines in an open code fence alone (h5tq)", () => {
  const out = toMarkdown(adf({ type: "codeBlock", attrs: {}, content: [text("| a |\n".repeat(3_000))] }));
  assert.ok(out.length > 9_900, `${out.length}`);
  assert.ok(out.endsWith("\n```\n… [truncated, see Jira]"), out.slice(-40));
});

test("a table before a cut code block keeps its blank line before the note (h5tq)", () => {
  const t = table(row(td("h")), row(td("d")));
  const out = toMarkdown(adf(t, { type: "codeBlock", attrs: {}, content: [text("`".repeat(12_000))] }));
  assert.equal(out, "| h |\n| --- |\n| d |\n\n… [truncated, see Jira]");
});

test("formatComments never leaves a partial table row (h5tq)", () => {
  const body = adf(table(...Array(150).fill(row(td("x".repeat(96))))));
  const out = formatComments([{ author: { displayName: "Ada" }, created: "2026-12-01T10:00:00.000Z", body }], "UTC");
  assert.ok(out.length <= 10_000, `${out.length}`);
  assert.ok(out.endsWith("x |\n\n… [truncated, see Jira]"), out.slice(-60));
});

test("fieldText keeps the pointer for a table in an ADF field (h5tq)", () => {
  const t = table(row(td("h")), row(td("d")));
  assert.equal(fieldText(adf(t)), "[table: see Jira]");
  assert.equal(fieldText(adf({ type: "expand", content: [para(text("e")), t] })), "e [table: see Jira]");
});

test("toMarkdown falls back for unknown nodes", () => {
  // any other node: its text children, or [see Jira] when it has none
  assert.equal(toMarkdown(adf({ type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [para(text("done thing"))] }] })), "☑ done thing");
  assert.equal(toMarkdown(adf(para(text("a "), { type: "mysteryNode" }, text(" b")))), "a [see Jira] b");
});

const expand = (/** @type {string} */ title, /** @type {any[]} */ ...content) => ({ type: "expand", attrs: { title }, content });
const task = (/** @type {string} */ state, /** @type {any[]} */ ...content) => ({ type: "taskItem", attrs: { state }, content });
const taskList = (/** @type {any[]} */ ...content) => ({ type: "taskList", content });
const emoji = (/** @type {any} */ attrs) => ({ type: "emoji", attrs });

test("an expand shows its title in bold before its body (nv28)", () => {
  const out = toMarkdown(adf(expand("Steps to reproduce", taskList(task("DONE", text("open it")), task("TODO", text("save"))))));
  assert.equal(out, "**Steps to reproduce**\n\n☑ open it\n\n☐ save");
  assert.equal(toMarkdown(adf({ ...expand("T", para(text("b"))), type: "nestedExpand" })), "**T**\n\nb");
  assert.equal(toMarkdown(adf(expand("Only *title*\n# x", { type: "media" }))), "**Only \\*title\\* \\# x**\n\n[attachment: see Jira]", "escaped, on one line");
  assert.equal(toMarkdown(adf(expand("", para(text("b"))))), "b", "no title, no paragraph");
});

test("a task shows its state as a sign, never as a Markdown task (nv28)", () => {
  assert.equal(toMarkdown(adf(taskList(task("DONE", text("a")), task("TODO", emoji({ shortName: ":b:" })), task("TODO")))), "☑ a\n\n☐ :b:\n\n☐ ");
});

test("an emoji without its text shows its shortName, escaped (nv28)", () => {
  assert.equal(toMarkdown(adf(para(emoji({ shortName: ":a_b:" })))), ":a\\_b:");
});

test("a table cell shows an expand title and a task state (nv28)", () => {
  assert.equal(inCell(expand("T", para(text("b"))), taskList(task("DONE", text("d")), task("TODO", text("o")))), "**T** / b / ☑ d / ☐ o");
});

test("a body in the new form gets a part hash with the converter version, a plain body keeps its hash (nv28)", () => {
  const hash = (/** @type {any} */ node) => owned("complete", { key: "A-1", fields: { description: adf(node) } }).parts.description;
  // Each literal is the hash of the body alone, without the converter version.
  assert.notEqual(hash(expand("", para(text("a")))), "3658bc8a");
  assert.notEqual(hash({ type: "nestedExpand", content: [para(text("a"))] }), "1c8d1733");
  assert.notEqual(hash(taskList(task("DONE", text("a")))), "ae27a960");
  assert.notEqual(hash(para(emoji({ shortName: ":a:" }))), "666da9f8");
  assert.equal(hash(para(emoji({ text: "x" }))), "fe220189");
  assert.equal(hash(para(text("a"))), "c8c83519");
});

test("toMarkdown returns an empty string for null or invalid ADF", () => {
  assert.equal(toMarkdown(null), "");
  assert.equal(toMarkdown(undefined), "");
  assert.equal(toMarkdown({ type: "doc" }), "");
  assert.equal(toMarkdown("nonsense"), "");
});

test("toMarkdown caps the output within 10,000 characters including fence and suffix", () => {
  const huge = { type: "codeBlock", attrs: { language: "txt" }, content: [text("x".repeat(20_000))] };
  const one = toMarkdown(adf(huge));
  assert.ok(one.length <= 10_000, `single block: ${one.length}`);
  // Falsifiable after thymer-jira-ypp: a truncation inside the block must close the fence before
  // the note — the old `|| one.includes("```")` disjunct was satisfied by the opening fence alone.
  assert.ok(one.endsWith("```\n… [truncated, see Jira]"), "the cut fence closes");
  const many = adf(...Array.from({ length: 500 }, (_, i) => para(text(`paragraph ${i} `.repeat(20)))));
  const out = toMarkdown(many);
  assert.ok(out.length <= 10_000, `many blocks: ${out.length}`);
  assert.ok(out.endsWith("… [truncated, see Jira]"));
});

test("toMarkdown survives every recorded P0.7 fixture description", () => {
  for (const name of ["DEMOPL-4733", "DEMO-5245", "DEMOFR-4529", "DEMAL-942", "DMO-1612", "DEMOFR-4559", "DEMOTT-7614"]) {
    const fx = JSON.parse(readFileSync(new URL(`./fixtures/issue-${name}.json`, import.meta.url), "utf8"));
    const out = toMarkdown(fx.fields.description);
    assert.equal(typeof out, "string");
    assert.ok(out.length <= 10_000, `${name}: ${out.length}`);
  }
  // the shapes P0.7 recorded really come through — falsifiable after thymer-jira-ypp: this fixture
  // converts to its prose paragraph and A/C bullet list, so the old `|| out.length > 0` disjunct
  // (true for any output) is replaced by the recorded content itself. The text is scrubbed by
  // probes/scrub.mjs (jhk.1), so the assertions match the masked shape, letter runs of 2-9 and 8-4-3-4.
  const fx = JSON.parse(readFileSync(new URL("./fixtures/issue-DEMOPL-4733.json", import.meta.url), "utf8"));
  const out = toMarkdown(fx.fields.description);
  assert.ok(out.startsWith("xx x xxxxxxxx xxxxxxxxx,"), "the opening paragraph converts");
  assert.ok(out.includes("\n- xxxxxxxx xxxx xxx xxxx"), "the A/C bullet list converts");
});

test("a codeBlock containing its own fence lines stays well-formed and truncates closed (u84)", () => {
  const codeDoc = (/** @type {string} */ text) => ({ version: 1, type: "doc", content: [{ type: "codeBlock", attrs: {}, content: [{ type: "text", text }] }] });
  // No truncation: CommonMark closes a fence on any pure backtick line, so the wrapper must out-fence it.
  const small = toMarkdown(codeDoc("before\n```\nafter"));
  assert.ok(small.startsWith("````\nbefore\n```\nafter\n````"), JSON.stringify(small));
  // Truncated inside such a block: the tail closes with at least the opening fence's length.
  const big = toMarkdown(codeDoc("x".repeat(12_000) + "\n```\ny"));
  assert.ok(big.endsWith("````\n… [truncated, see Jira]"), `tail: …${big.slice(-40)}`);
});

test("a 4-space indented fence line inside a capped block does not hide the open block (by7.32)", () => {
  const codeDoc = (/** @type {string} */ t) => ({ version: 1, type: "doc", content: [{ type: "codeBlock", attrs: {}, content: [{ type: "text", text: t }] }] });
  const big = toMarkdown(codeDoc("a\n    ```\n" + "x".repeat(12_000)));
  assert.ok(big.startsWith("```\na\n    ```\n"), "an indented run is content, so the wrapper stays at 3");
  assert.ok(big.endsWith("\n```\n… [truncated, see Jira]"), `tail: …${big.slice(-40)}`);
});

test("a fence longer than the cap stays within it", () => {
  const block = (/** @type {string} */ t) => ({ type: "codeBlock", attrs: {}, content: [text(t)] });
  const huge = toMarkdown(adf(block("`".repeat(12_000))));
  assert.ok(huge.length <= 10_000, `length ${huge.length}`);
  assert.ok(huge.endsWith("… [truncated, see Jira]"));
  assert.ok(!huge.includes("`"), "no backtick run survives");
  const mixed = toMarkdown(adf(para(text("p".repeat(9_000))), block("`".repeat(3_000))));
  assert.ok(mixed.length <= 10_000, `length ${mixed.length}`);
  assert.ok(mixed.endsWith("… [truncated, see Jira]"));
});

test("a text ! before a link never forms an image", () => {
  const out = toMarkdown(adf(para(text("Look!"), text("img", [{ type: "link", attrs: { href: "https://x.io/a.png" } }]))));
  assert.ok(out.includes("\\![img]("), out);
  assert.ok(!/(^|[^\\])!\[/.test(out), out);
});

test("paragraph text that looks like a block start stays a paragraph", () => {
  const md = (/** @type {...any} */ ...c) => toMarkdown(adf(para(...c)));
  assert.equal(md(text("- x")), "\\- x");
  assert.equal(md(text("1. x")), "1\\. x");
  assert.equal(md(text("1) x")), "1\\) x");
  assert.equal(md(text("+ x")), "\\+ x");
  assert.equal(md(text("a"), { type: "hardBreak" }, text("---")), "a\n\\---");
  assert.equal(md(text("a"), { type: "hardBreak" }, text("===")), "a\n\\===");
  assert.equal(md(text("a"), { type: "hardBreak" }, text("  - y")), "a\n  \\- y");
  assert.equal(md(text("    x")), "x");
  assert.equal(toMarkdown(adf({ type: "heading", attrs: { level: 2 }, content: [text("- x")] })), "## \\- x");
});

test("a codeBlock line with an indented inner fence is out-fenced", () => {
  const out = toMarkdown({ version: 1, type: "doc", content: [{ type: "codeBlock", attrs: {}, content: [{ type: "text", text: "a\n  ```\nb" }] }] });
  assert.equal(out, "````\na\n  ```\nb\n````");
});

// ---------------------------------------------------------------- formatComments (task 6)

const comment = (/** @type {string | null} */ author, /** @type {string} */ created, /** @type {string} */ bodyText = "body") => ({
  author: author === null ? null : { displayName: author },
  created,
  body: adf(para(text(bodyText))),
});

test("formatComments says No comments. for an empty list", () => {
  assert.equal(formatComments([], "UTC"), "No comments.");
  assert.equal(formatComments(null, "UTC"), "No comments.");
});

test("formatComments renders newest first with the author header in the zone", () => {
  const out = formatComments([comment("Old", "2026-12-01T10:00:00.000Z"), comment("New", "2026-12-02T10:00:00.000Z")], "UTC");
  assert.ok(out.indexOf("### New — 2026-12-02 10:00") < out.indexOf("### Old — 2026-12-01 10:00"));
  const berlin = formatComments([comment("A", "2026-12-01T10:00:00.000Z")], "Europe/Berlin");
  assert.ok(berlin.includes("### A — 2026-12-01 11:00"), berlin); // winter offset +1
});

test("formatComments writes Unknown for a null author and converts the body", () => {
  const out = formatComments([comment(null, "2026-12-01T10:00:00.000Z", "hi *there*")], "UTC");
  assert.ok(out.startsWith("### Unknown — 2026-12-01 10:00"));
  assert.ok(out.includes("hi \\*there\\*"), out);
});

test("formatComments falls back to UTC on an unusable zone", () => {
  const list = [comment("A", "2026-12-01T10:00:00.000Z")];
  assert.equal(formatComments(list, "Not/AZone"), formatComments(list, "UTC"));
});

test("formatComments stops at the 10,000-character budget and truncates one oversized comment", () => {
  const big = "y".repeat(9_950); // leaves no room for a second entry
  const many = [comment("First", "2026-12-02T10:00:00.000Z", big), comment("Second", "2026-12-01T10:00:00.000Z", "small")];
  const out = formatComments(many, "UTC");
  assert.ok(out.length <= 10_000, `length ${out.length}`);
  assert.ok(out.includes("### First"));
  assert.ok(!out.includes("### Second"), "older comments stop once the budget is reached");

  const single = formatComments([comment("Solo", "2026-12-01T10:00:00.000Z", "z".repeat(50_000))], "UTC");
  assert.ok(single.length <= 10_000);
  assert.ok(single.endsWith("… [truncated, see Jira]"), single.slice(-40));
});

// ---------------------------------------------------------------- review findings (group C)

test("only http(s) destinations become links and unsafe target characters are encoded (S8)", () => {
  // a javascript: href never becomes a link; the text remains, escaped
  const js = text("click", [{ type: "link", attrs: { href: "javascript:alert(1)" } }]);
  assert.equal(toMarkdown(adf(para(js))), "click");
  // whitespace and angle brackets are percent-encoded inside the target
  const sp = text("t", [{ type: "link", attrs: { href: "https://x.dev/a b<c>d" } }]);
  assert.equal(toMarkdown(adf(para(sp))), "[t](https://x.dev/a%20b%3Cc%3Ed)");
  // a card with a non-http scheme renders as escaped text, never a link
  assert.equal(toMarkdown(adf(para({ type: "inlineCard", attrs: { url: "javascript:x" } }))), "javascript:x");
  // the card's link text is escaped
  assert.equal(toMarkdown(adf(para({ type: "inlineCard", attrs: { url: "https://x.dev/f*g" } }))), "[https://x.dev/f\\*g](https://x.dev/f*g)");
});

test("the codeBlock language keeps only [\\w+-] characters (S8)", () => {
  const block = { type: "codeBlock", attrs: { language: "js\n```\ninjected\n``` ; rm -rf /" }, content: [text("x")] };
  assert.equal(toMarkdown(adf(block)), "```jsinjectedrm-rf\nx\n```");
  assert.equal(toMarkdown(adf({ type: "codeBlock", attrs: { language: "py`thon" }, content: [text("c")] })), "```python\nc\n```");
});

test("a blockquote prefixes every line, multi-line blocks included (S8)", () => {
  const li = (/** @type {string} */ t) => ({ type: "listItem", content: [para(text(t))] });
  const q = { type: "blockquote", content: [{ type: "bulletList", content: [li("one"), li("two")] }] };
  assert.equal(toMarkdown(adf(q)), "> - one\n> - two");
});

test("inline code fences out-length the content and pads edge backticks (S8)", () => {
  const code = (/** @type {string} */ t) => text(t, [{ type: "code" }]);
  assert.equal(toMarkdown(adf(para(code("a``b")))), "```a``b```");
  assert.equal(toMarkdown(adf(para(code("`lead")))), "`` `lead ``");
  assert.equal(toMarkdown(adf(para(code("trail`")))), "`` trail` ``");
  assert.equal(toMarkdown(adf(para(code("``")))), "``` `` ```");
});

test("formatComments escapes the author and folds its line breaks into spaces (S8)", () => {
  const out = formatComments([{ author: { displayName: "Ada\n[Bot] #1" }, created: "2026-12-01T10:00:00.000Z", body: adf(para(text("b"))) }], "UTC");
  assert.ok(out.startsWith("### Ada \\[Bot\\] \\#1 — 2026-12-01 10:00"), out);
});

test("task and decision lists with bare-text items never render empty (P6)", () => {
  const tasks = adf({ type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [text("buy milk")] }] });
  assert.equal(toMarkdown(tasks), "☑ buy milk");
  const decisions = adf({ type: "decisionList", content: [{ type: "decisionItem", attrs: { id: "d1" }, content: [text("go with A")] }] });
  assert.ok(toMarkdown(decisions).includes("go with A"), JSON.stringify(toMarkdown(decisions)));
  // an unknown node whose children include a bare text node, and the bare text node itself
  assert.equal(toMarkdown(adf({ type: "mysteryNode", content: [text("inner")] })), "inner");
  assert.equal(toMarkdown(adf(text("bare"))), "bare");
});

test("every inline node has one rendering at block and inline positions (S17)", () => {
  const nodes = [
    { type: "mention", attrs: { text: "Ada L" } },
    { type: "emoji", attrs: { text: ":smile:" } },
    { type: "status", attrs: { text: "Done" } },
    { type: "date", attrs: { timestamp: Date.parse("2026-03-04T23:59:00Z") } },
    { type: "inlineCard", attrs: { url: "https://x.dev/f" } },
    { type: "blockCard", attrs: { url: "javascript:alert(1)" } },
  ];
  for (const n of nodes) assert.equal(toMarkdown(adf(para(n))), toMarkdown(adf(n)), JSON.stringify(n));
});

test("a link href with surrounding whitespace stays an https target", () => {
  const md = toMarkdown({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: " https://a.example/p " } }] }] }] });
  assert.equal(md, "[x](https://a.example/p)");
});

test("toMarkdown drops a surrogate the fence cut splits (jhk.78)", () => {
  // The fence cut keeps 9,972 characters; "```\n" takes four, so the emoji starts one before the edge.
  const code = { type: "codeBlock", attrs: {}, content: [text("y".repeat(9_967) + "\u{1F600}" + "y".repeat(20_000))] };
  const out = toMarkdown(adf(code));
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), "the truncated output holds a lone surrogate");
  assert.ok(out.endsWith("\n```\n… [truncated, see Jira]"));
});

test("isIssueKey accepts only a whole issue key (by7.9)", () => {
  assert.equal(isIssueKey("AB_1-2"), true);
  for (const k of ["A-1)", "a-1", "A-1 ", "AB-1) OR project = X", "", 42, null]) assert.equal(isIssueKey(k), false, `rejects ${JSON.stringify(k)}`);
});

test("ORDER BY right after a closing parenthesis or quote is the trailing clause (thymer-jira-22s.17)", () => {
  assert.equal(withUpdatedFilter("(project = A)ORDER BY rank", "s"), '((project = A)) AND updated >= "s" ORDER BY rank');
  assert.equal(withUpdatedFilter('summary ~ "x"ORDER BY rank', "s"), '(summary ~ "x") AND updated >= "s" ORDER BY rank');
});

test("formatComments says how many comments it omits, inside the cap (781)", () => {
  const two = [comment("B", "2026-12-02T10:00:00.000Z"), comment("A", "2026-12-01T10:00:00.000Z")];
  assert.ok(formatComments(two, "UTC", 7).endsWith("\n\n_5 older comments are not shown; see Jira._"));
  assert.ok(!formatComments(two, "UTC", 2).includes("not shown"));
  const big = [comment("First", "2026-12-02T10:00:00.000Z", "y".repeat(9_950)), comment("Second", "2026-12-01T10:00:00.000Z", "small")];
  const out = formatComments(big, "UTC", 2);
  assert.ok(out.length <= 10_000, `length ${out.length}`);
  assert.ok(out.endsWith("_1 older comment is not shown; see Jira._"), out.slice(-60));
});

test("a capped comment list hashes its total (781)", () => {
  const hash = (/** @type {number} */ total) => owned("complete", { key: "A-1", fields: { comment: { total, comments: [{ id: "1" }] } } }).hash;
  assert.notEqual(hash(150), hash(149));
  assert.equal(hash(1), owned("complete", { key: "A-1", fields: { comment: { comments: [{ id: "1" }] } } }).hash);
});

test("code in a quote leaves the quote so the importer keeps it (kvt)", () => {
  const code = { type: "codeBlock", content: [text("a\nb")] };
  const quote = { type: "blockquote", content: [para(text("q")), code, para(text("after"))] };
  assert.equal(toMarkdown(adf(quote)), "> q\n```\na\nb\n```\n> after");
  const listed = { type: "blockquote", content: [{ type: "bulletList", content: [{ type: "listItem", content: [para(text("x")), code] }] }] };
  assert.equal(toMarkdown(adf(listed)), "- x\n  ```\n  a\n  b\n  ```");
});

test("a list item that opens with code keeps a marker line before the fence (kvt)", () => {
  const code = { type: "codeBlock", content: [text("c")] };
  for (const content of [[code], [{ type: "paragraph" }, code]]) {
    const list = { type: "bulletList", content: [{ type: "listItem", content }, { type: "listItem", content: [para(text("next"))] }] };
    assert.equal(toMarkdown(adf(list)), "- ​\n  ```\n  c\n  ```\n- next");
  }
});

test("list continuation lines indent by two, the width the importer strips (kvt)", () => {
  const item = { type: "listItem", content: [para(text("x")), { type: "codeBlock", content: [text("c")] }] };
  assert.equal(toMarkdown(adf({ type: "orderedList", content: [item] })), "1. x\n  ```\n  c\n  ```");
});

test("a huge code block in a list item converts without a stack overflow (d7t)", () => {
  const item = { type: "listItem", content: [{ type: "codeBlock", content: [text("x\n".repeat(200_000))] }] };
  assert.ok(toMarkdown(adf({ type: "bulletList", content: [item] })).length <= 10_000);
});

test("nesting past the depth limit renders as a pointer, fast (k8p)", () => {
  /** @type {any} */ let n = para(text("leaf"));
  for (let i = 0; i < 2000; i++) n = { type: "bulletList", content: [{ type: "listItem", content: [para(text("x")), n] }] };
  const t = performance.now();
  const out = toMarkdown(adf(n));
  assert.ok(performance.now() - t < 200, `took ${performance.now() - t} ms`);
  assert.ok(out.includes("[see Jira]"));
});

test("emphasis uses underscores, which Thymer reads mid-word and next to bold (w3u, 0mo)", () => {
  assert.equal(toMarkdown(adf(para(text("foo", [{ type: "em" }]), text("bar")))), "_foo_bar");
});

test("a Jira offset without a colon parses (amb)", async () => {
  const { parseJiraTime } = await import("../src/issue.js");
  assert.equal(parseJiraTime("2026-12-01T10:00:00.000+0100"), Date.parse("2026-12-01T09:00:00.000Z"));
  assert.equal(parseJiraTime("2026-12-01T10:00:00.000Z"), Date.parse("2026-12-01T10:00:00.000Z"));
  assert.ok(Number.isNaN(parseJiraTime(undefined)));
});

test("a deep inline chain renders as a pointer, fast (k8p)", () => {
  /** @type {any} */ let n = text("leaf");
  for (let i = 0; i < 3000; i++) n = { type: "unknownInline", content: [n] };
  const t = performance.now();
  const out = toMarkdown(adf(para(n)));
  assert.ok(performance.now() - t < 200, `took ${performance.now() - t} ms`);
  assert.ok(out.includes("[see Jira]"));
});

test("each text node gets one style, the only form Thymer imports (0mo)", () => {
  const md = (/** @type {any[]} */ ...c) => toMarkdown(adf(para(...c)));
  assert.equal(md(text("b", [{ type: "em" }, { type: "strong" }]), text(" e")), "**b** e");
  assert.equal(md(text("a", [{ type: "em" }]), text("b", [{ type: "em" }, { type: "strong" }])), "_a_**b**");
  assert.equal(md(text("a", [{ type: "em" }]), text("b", [{ type: "em" }, { type: "strike" }])), "_ab_");
  assert.equal(md(text("c", [{ type: "code" }, { type: "strong" }]), text(" d")), "`c` d");
  assert.equal(md(text("gone", [{ type: "strike" }])), "gone");
  assert.equal(md(text("b", [{ type: "strong" }, { type: "link", attrs: { href: "https://x.dev/a" } }])), "[b](https://x.dev/a)");
});

// ---------------------------------------------------------------- per-part stamp (thymer-jira-c3u)

/** The complete-level stamp of an issue as the store keeps it: the row plan() compares against. @param {any} issue */
const stampRow = (issue) => ({ key: issue.key, ...readStamp(owned("complete", issue).stamp) });

test("the hash is pinned per level, and the omitted-comment total stays in it (c3u, kvl7.22)", () => {
  assert.equal(owned("minimal", FULL).hash, "d121adfb");
  assert.equal(owned("extended", FULL).hash, "6f79e714");
  assert.equal(owned("complete", FULL).hash, "2c2261f8");
  const long = { ...FULL, fields: { ...FULL.fields, comment: { total: 150, comments: [{ id: "1" }] } } };
  assert.equal(owned("complete", long).hash, "9daf34b9", "the omitted-comment total stays in the hash");
});

test("owned returns per-part hashes and a stamp readStamp reads back (c3u)", () => {
  const setId = (/** @type {string} */ level) => readStamp(owned(level, FULL).stamp).setId;
  const min = owned("minimal", FULL);
  assert.deepEqual(min.parts, {});
  assert.equal(min.stamp, `${min.hash}   minimal ${setId("minimal")}`, "empty part slots stay in the stamp");
  const ext = owned("extended", FULL);
  assert.match(String(ext.parts.description), /^[0-9a-f]{8}$/);
  assert.equal(ext.parts.comments, undefined);
  assert.equal(ext.stamp, `${ext.hash} ${ext.parts.description}  extended ${setId("extended")}`);
  const full = owned("complete", FULL);
  assert.match(String(full.parts.comments), /^[0-9a-f]{8}$/);
  assert.equal(full.stamp, `${full.hash} ${full.parts.description} ${full.parts.comments} complete ${setId("complete")}`);
  for (const [o, level] of /** @type {const} */ ([[min, "minimal"], [ext, "extended"], [full, "complete"]])) assert.deepEqual(readStamp(o.stamp), { hash: o.hash, parts: o.parts, level, setId: setId(level) });
});

test("readStamp reads an old single hash, an empty value and a stamp with an empty description slot (c3u)", () => {
  assert.deepEqual(readStamp("e5772184"), { hash: "e5772184", parts: {}, level: undefined, setId: "" });
  assert.deepEqual(readStamp(""), { hash: "", parts: {}, level: undefined, setId: "" });
  assert.deepEqual(readStamp(undefined), { hash: "", parts: {}, level: undefined, setId: "" });
  assert.deepEqual(readStamp("h1  c1"), { hash: "h1", parts: { comments: "c1" }, level: undefined, setId: "" });
  assert.deepEqual(readStamp("h1  c1 complete s1"), { hash: "h1", parts: { comments: "c1" }, level: "complete", setId: "s1" });
  assert.equal(readStamp("h1 d1 c1 bogus s1").level, undefined, "a level outside LEVELS reads as none");
});

test("a status-only change redoes no part, a description change only the description, a comment change only the comments (c3u)", () => {
  const rows = [stampRow(FULL)];
  const withFields = (/** @type {any} */ over) => ({ ...FULL, fields: { ...FULL.fields, ...over } });
  const redo = (/** @type {any} */ issue) => { const [p] = plan([issue], rows, "complete"); return [p.action, p.redo]; };
  assert.deepEqual(redo(withFields({ status: { name: "Done" } })), ["update", { description: false, comments: false }]);
  assert.deepEqual(redo(withFields({ description: { type: "doc", content: [{ type: "paragraph" }] } })), ["update", { description: true, comments: false }]);
  assert.deepEqual(redo(withFields({ comment: { comments: [{ id: "1" }, { id: "2" }] } })), ["update", { description: false, comments: true }]);
  assert.deepEqual(redo(FULL), ["skip", { description: false, comments: false }]);
});

test("an old row without part hashes redoes both parts, and a created entry does too (c3u)", () => {
  const old = [{ key: "A-1", hash: "deadbeef" }];
  assert.deepEqual(plan([FULL], old, "complete")[0].redo, { description: true, comments: true });
  assert.deepEqual(plan([FULL], [], "complete")[0].redo, { description: true, comments: true });
  const sameHash = [{ key: "A-1", ...readStamp(owned("complete", FULL).hash) }];
  assert.equal(plan([FULL], sameHash, "complete")[0].action, "update", "an old row with no level is stale, so its stamp is rewritten even when the hash matches (kvl7.22)");
});

test("plan redoes a stored row of the old converter version: the parts that hold a table, and no other (h5tq)", () => {
  const p = para(text("a"));
  const issue = (/** @type {any} */ node) => ({ key: "A-1", fields: { summary: "S", description: adf(node), comment: { comments: [{ id: "1", body: adf(node) }] } } });
  // Both stamps were written by the converter that showed a pointer for a table.
  const old = (/** @type {string} */ stamp) => [{ key: "A-1", ...readStamp(stamp) }];
  const [withTable] = plan([issue(table(row(cell(p))))], old("1e4ee97b e159801a b679ed00 complete b9bd4ed4"), "complete");
  assert.deepEqual([withTable.action, withTable.redo], ["update", { description: true, comments: true }]);
  const [without] = plan([issue(p)], old("3d5e375b c8c83519 bb6aee1f complete b9bd4ed4"), "complete");
  assert.deepEqual([without.action, without.redo], ["update", { description: false, comments: false }]);
  assert.equal(plan([issue(p)], old(without.owned.stamp), "complete")[0].action, "skip", "asked once");
});

test("resultSegments is the one linkobj of a result line, and nothing else (kvl7.7)", () => {
  assert.deepEqual(resultSegments({ title: "A-1 Login", url: "https://x.test/browse/A-1" }), [{ type: "linkobj", text: { link: "https://x.test/browse/A-1", title: "A-1 Login" } }]);
});

test("highestLevel is the one highest-level rule: LEVELS order, undefined ignored, minimal when empty (kvl7.21)", () => {
  assert.equal(highestLevel(["minimal", undefined, "extended"]), "extended");
  assert.equal(highestLevel(["complete", "extended"]), "complete");
  assert.equal(highestLevel([]), "minimal");
  assert.equal(highestLevel([undefined]), "minimal");
});

// ---------------------------------------------------------------- editable fields per level (kvl7.22)

/** The effective ids of a level, in order. @param {any} fields @param {string} level */
const idsOf = (fields, level) => levelFields(fields, level).map((f) => f.id);

test("levelFields with the defaults equals the old fixed lists, level by level (kvl7.22)", () => {
  assert.deepEqual(idsOf(DEFAULT_FIELDS, "minimal"), ["summary", "status"]);
  assert.deepEqual(idsOf(DEFAULT_FIELDS, "extended"), ["summary", "status", "priority", "assignee", "description"]);
  assert.deepEqual(idsOf(DEFAULT_FIELDS, "complete"), ["summary", "status", "priority", "assignee", "description", "comment"]);
  assert.deepEqual(levelFields(undefined, "extended"), levelFields(DEFAULT_FIELDS, "extended"), "an absent set means the defaults");
  assert.deepEqual(idsOf(DEFAULT_FIELDS, "bogus"), ["summary", "status"], "an unknown level reads as minimal");
});

test("a higher level always holds every lower level's fields, and fieldsFor follows the config (kvl7.22)", () => {
  const fields = { minimal: [{ id: "summary", name: "Summary" }, { id: "labels", name: "Labels" }], extended: [{ id: "duedate", name: "Due" }], complete: [] };
  assert.deepEqual(fieldsFor("minimal", "", fields), ["summary", "labels", "updated"]);
  assert.deepEqual(fieldsFor("complete", "%reporter%", fields), ["summary", "labels", "duedate", "reporter", "updated"]);
});

test("fieldText flattens a Jira value to one line (kvl7.22)", () => {
  assert.equal(fieldText({ displayName: "Ada" }), "Ada");
  assert.equal(fieldText([{ name: "a" }, { name: "b" }]), "a, b");
  assert.equal(fieldText({ value: "Opt" }), "Opt");
  assert.equal(fieldText(null), "");
  assert.equal(fieldText(undefined), "");
  assert.equal(fieldText(5), "5");
  assert.equal(fieldText(false), "false");
  assert.equal(fieldText("2026-12-01"), "2026-12-01");
  assert.equal(fieldText(["x", "y"]), "x, y");
  const doc = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }, { type: "paragraph", content: [{ type: "text", text: "two" }] }] };
  assert.equal(fieldText(doc), "one two", "an ADF document keeps no line break");
  assert.equal(fieldText("a\nb"), "a b");
});

test("fieldText shows the key of a parent issue (lo0y)", () => {
  assert.equal(fieldText({ id: "10001", key: "ABC-1", fields: { summary: "Parent" } }), "ABC-1");
});

test("fieldText shows the file name of an attachment (lo0y)", () => {
  assert.equal(fieldText([{ filename: "a.png" }]), "a.png");
});

test("fieldText joins a cascading select and its child with ' > ' (lo0y)", () => {
  assert.equal(fieldText({ value: "HW", child: { value: "Disk" } }), "HW > Disk");
  assert.equal(fieldText({ value: "a*b", child: { value: "c_d" } }), "a\\*b > c\\_d", "the child text is escaped too");
});

test("fieldText shows an issue link by its type and the key of the linked issue (lo0y)", () => {
  assert.equal(fieldText([{ type: { outward: "blocks", inward: "is blocked by" }, outwardIssue: { key: "ABC-2" } }]), "blocks ABC-2");
  assert.equal(fieldText([{ type: { outward: "blocks", inward: "is blocked by" }, inwardIssue: { key: "ABC-3" } }]), "is blocked by ABC-3");
});

test("fieldText shows the vote count and the watch count of an issue (3p4x)", () => {
  assert.equal(fieldText({ self: "https://example.atlassian.net/rest/api/3/issue/1/votes", votes: 0, hasVoted: false }), "0");
  assert.equal(fieldText({ self: "https://example.atlassian.net/rest/api/3/issue/1/votes", votes: 4, hasVoted: true }), "4");
  assert.equal(fieldText({ watchCount: 3, isWatching: true }), "3");
});

test("fieldText shows the percent of a progress with a % sign, or its total without one (3p4x)", () => {
  assert.equal(fieldText({ progress: 3600, total: 7200, percent: 50 }), "50%");
  assert.equal(fieldText({ progress: 0, total: 0 }), "0");
  assert.equal(fieldText({ progress: 0, total: 0, percent: 0 }), "0%");
});

test("fieldText joins the time-tracking parts that exist, spent then left then estimated (3p4x)", () => {
  assert.equal(fieldText({ originalEstimate: "5h", remainingEstimate: "3h", timeSpent: "2h", originalEstimateSeconds: 18000, remainingEstimateSeconds: 10800, timeSpentSeconds: 7200 }), "2h spent, 3h left, 5h estimated");
  assert.equal(fieldText({ originalEstimate: "5h" }), "5h estimated");
  assert.equal(fieldText({ timeSpent: "a*b" }), "a\\*b spent", "the time text is escaped too");
  assert.equal(fieldText({}), "");
});

test("fieldText shows the total of a worklog (3p4x)", () => {
  assert.equal(fieldText({ startAt: 0, maxResults: 20, total: 4, worklogs: [] }), "4");
});

test("fieldsMd writes one Name: value line per field with no place of its own, in list order (kvl7.22)", () => {
  const md = fieldsMd(levelFields(DEFAULT_FIELDS, "complete"), FULL);
  assert.equal(md, "Status: To Do\n\nPriority: High\n\nAssignee: Ada");
});

test("fieldsMd escapes markdown in field names and string values, and never twice in an ADF value (kvl7.44)", () => {
  const one = (/** @type {string} */ name, /** @type {any} */ value) => fieldsMd([{ id: "f", name }], { fields: { f: value } });
  assert.equal(one("Assignee", { displayName: "![x](https://evil.example/p.png)" }), "Assignee: !\\[x\\](https://evil.example/p.png)", "a value cannot open an image");
  assert.equal(one("Labels", ["a [b](javascript:1)"]), "Labels: a \\[b\\](javascript:1)", "a label cannot open a link");
  assert.equal(one("1. Rank", "v"), "1\\. Rank: v", "a name cannot open a list");
  assert.equal(one("![n](https://evil.example/n.png)", "v"), "!\\[n\\](https://evil.example/n.png): v", "a name cannot open an image");
  const adf = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "a*b" }] }] };
  assert.equal(one("Note", adf), "Note: a\\*b", "an ADF value is escaped once");
});

test("a changed list changes the setId and the hash (kvl7.22)", () => {
  const base = levelFields(DEFAULT_FIELDS, "minimal");
  const more = [...base, { id: "labels", name: "Labels" }];
  const a = owned("minimal", FULL, base);
  const b = owned("minimal", FULL, more);
  assert.notEqual(readStamp(a.stamp).setId, readStamp(b.stamp).setId);
  assert.notEqual(a.hash, b.hash);
  const renamed = owned("minimal", FULL, base.map((f) => (f.id === "status" ? { ...f, name: "State" } : f)));
  assert.notEqual(readStamp(a.stamp).setId, readStamp(renamed.stamp).setId, "a rename is a change too");
  assert.notEqual(a.hash, renamed.hash);
  assert.equal(a.hash, owned("minimal", FULL, base).hash, "the same list hashes alike");
});

test("a row of the old 3-slot format has no level, so it is stale (kvl7.22)", () => {
  const old = { key: "A-1", ...readStamp("e5772184 d1 c1") };
  assert.equal(old.level, undefined);
  assert.equal(stale(old, "minimal", DEFAULT_FIELDS), true);
  assert.equal(stale(undefined, "minimal", DEFAULT_FIELDS), true, "no row is stale");
});

test("stale: a higher stored level is not stale, a lower one is, a changed own-level list is (F22-3)", () => {
  const row = (/** @type {string} */ level, fields = DEFAULT_FIELDS) => ({ key: "A-1", ...readStamp(owned(level, FULL, levelFields(fields, level)).stamp) });
  assert.equal(stale(row("complete"), "minimal", DEFAULT_FIELDS), false, "a complete row asked at minimal keeps its level: no downgrade");
  assert.equal(stale(row("complete"), "complete", DEFAULT_FIELDS), false);
  assert.equal(stale(row("minimal"), "extended", DEFAULT_FIELDS), true, "a minimal row asked at extended is stale");
  const changed = { ...DEFAULT_FIELDS, minimal: [...DEFAULT_FIELDS.minimal, { id: "labels", name: "Labels" }] };
  assert.equal(stale(row("minimal"), "minimal", changed), true, "the list of the row's own level changed");
  assert.equal(stale(row("complete"), "minimal", changed), true, "a complete row holds the changed minimal list too");
  const onlyComplete = { ...DEFAULT_FIELDS, complete: [{ id: "comment", name: "Comments" }, { id: "labels", name: "Labels" }] };
  assert.equal(stale(row("minimal"), "minimal", onlyComplete), false, "a change above the row's level does not touch it");
});

test("makeTarget fills id, jql, level, note and form defaults and keeps valid values (kvl7.35)", () => {
  assert.deepEqual(makeTarget({}, 2), { id: "target-2", jql: "", level: "default", note: "", form: "list" });
  assert.deepEqual(makeTarget({ id: "a", jql: "x", level: "complete", note: "n1", form: "table" }, 0), { id: "a", jql: "x", level: "complete", note: "n1", form: "table" });
  assert.equal(makeTarget({ form: "x" }, 0).form, "list");
  assert.equal(makeTarget({ level: "bogus" }, 0).level, "default");
});

// ---------------------------------------------------------------- the result table (kvl7.25)

test("tableColumns are the fields of the level without the description and the comments (kvl7.25)", () => {
  assert.deepEqual(tableColumns(undefined, "minimal").map((f) => f.id), ["summary", "status"]);
  assert.deepEqual(tableColumns(undefined, "complete").map((f) => f.id), ["summary", "status", "priority", "assignee"]);
});

test("resultTable writes a key link and one cell per column; no value breaks its row (kvl7.25)", () => {
  const columns = ["summary", "labels", "rich", "none"].map((id) => ({ id, name: id === "labels" ? "La|bels" : id }));
  const rich = adf(para(text("a|b", [{ type: "code" }])), { type: "bulletList", content: [{ type: "listItem", content: [para(text("one"))] }] }, table(row(td("t1"), td("t2"))));
  const md = resultTable(columns, [{ key: "A_B-1", fields: { summary: "- x | [y](z)\nnext", labels: ["l1", "l2"], rich, none: null } }], "https://exampleco.atlassian.net/");
  assert.deepEqual(md.split("\n"), [
    "| Key | summary | La\\|bels | rich | none |",
    "| --- | --- | --- | --- | --- |",
    "| [A\\_B-1](https://exampleco.atlassian.net/browse/A_B-1) | \\- x \\| \\[y\\](z) next | l1, l2 | `a\\|b` / one / t1 / t2 |  |",
  ]);
});

test("tableSignature moves with the columns, the order, an update time and the site, and with nothing else (kvl7.25)", () => {
  const columns = [{ id: "summary", name: "Summary" }];
  /** @type {Array<[string, unknown]>} */ const pairs = [["A-1", "u1"], ["A-2", "u2"]];
  const base = tableSignature(columns, pairs, "exampleco.atlassian.net");
  assert.equal(tableSignature([...columns], [...pairs], "https://exampleco.atlassian.net/"), base);
  for (const other of [
    tableSignature([{ id: "summary", name: "Title" }], pairs, "exampleco.atlassian.net"),
    tableSignature([{ id: "status", name: "Summary" }], pairs, "exampleco.atlassian.net"),
    tableSignature(columns, [...pairs].reverse(), "exampleco.atlassian.net"),
    tableSignature(columns, [["A-1", "u1"], ["A-2", "u3"]], "exampleco.atlassian.net"),
    tableSignature(columns, pairs, "other.atlassian.net"),
  ]) assert.notEqual(other, base);
});

test("plan redoes a part that left the level, and none that neither the row nor the level holds (06ya)", () => {
  const redo = (/** @type {string} */ level, /** @type {any[]} */ rows) => plan([FULL], rows, level)[0].redo;
  assert.deepEqual(redo("extended", [stampRow(FULL)]), { description: false, comments: true });
  assert.deepEqual(redo("minimal", []), { description: false, comments: false });
});

test("the key scan of a long run without spaces takes linear time (1yvc)", () => {
  const t0 = performance.now();
  assert.deepEqual(keysOf({ type: "text", text: "a".repeat(100_000) }, "example.atlassian.net"), []);
  assert.ok(performance.now() - t0 < 200, "the scan must not start at every letter");
});


// ---------------------------------------------------------------- copied links (thymer-jira-ahz0)

test("linkify repairs a copied link that Thymer pasted as broken Markdown (ahz0)", () => {
  const site = "example.atlassian.net";
  const url = (/** @type {string} */ k) => `https://${site}/browse/${k}`;
  const text = (/** @type {string} */ t) => ({ type: "text", text: t });
  const link = (/** @type {string} */ t) => ({ type: "link", text: t });
  const obj = (/** @type {string} */ k) => ({ type: "linkobj", text: { link: url(k), title: k } });
  const issues = new Map([["DEMO-3", { key: "DEMO-3" }], ["DEMO-4", { key: "DEMO-4" }]]);
  const run = (/** @type {any[]} */ segs) => linkify(segs, site, "%key%", issues).segments;

  // the probed shape
  assert.deepEqual(run([text("[DEMO-3 title3]("), link(`${url("DEMO-3")})`), text(" tail3")]), [obj("DEMO-3"), text(" tail3")]);
  // brackets inside the title, from the text or from the template; the link ends the line
  assert.deepEqual(run([text("see [DEMO-3 [UI] title]("), link(`${url("DEMO-3")})`)]), [text("see "), obj("DEMO-3")]);
  assert.deepEqual(run([text("[[DEMO-3] title]("), link(`${url("DEMO-3")})`)]), [obj("DEMO-3")]);
  // two on one line: the rest of the first opens the second, and a comma joins the tail
  assert.deepEqual(
    run([text("[DEMO-3 t]("), link(`${url("DEMO-3")})[DEMO-4`), text(" t2]("), link(`${url("DEMO-4")}),`), text(" end")]),
    [obj("DEMO-3"), obj("DEMO-4"), text(", end")],
  );
  assert.deepEqual(run([text("[DEMO-3 t]("), link(`${url("DEMO-3")}),`)]), [obj("DEMO-3"), text(",")]);
});

test("linkify leaves a copied link without its own key in the title or without an answer (ahz0)", () => {
  const site = "example.atlassian.net";
  const link = { type: "link", text: `https://${site}/browse/DEMO-3)` };
  const untitled = [{ type: "text", text: "[the login bug](" }, link];
  assert.deepEqual(linkify(untitled, site, "%key%", new Map([["DEMO-3", {}]])).segments, untitled);
  const unresolved = [{ type: "text", text: "[DEMO-3 title](" }, link];
  assert.deepEqual(linkify(unresolved, site, "%key%", new Map()).segments, unresolved);
});
