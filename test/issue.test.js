// @ts-check
// Unit tests for the pure rules in src/issue.js (task 3 subset: normalizeSite, redact,
// unknownTokens, render, linkTitle; task 4: keysOf, fieldsFor, browseUrl, linkify).
// No SDK, no fetch, no clock. node --test.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isIssueKey, normalizeSite, redact, unknownTokens, render, linkTitle, keysOf, fieldsFor, browseUrl, linkify, formatJqlTime, withUpdatedFilter, owned, plan, readStamp, resolveLevel, makeTarget, highestLevel, levelFields, fieldText, fieldsMd, stale, DEFAULT_FIELDS, LEVELS, toMarkdown, formatComments, resultSegments } from "../src/issue.js";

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

test("owned values hold the title, and the comments only when the list holds them (kvl7.22)", () => {
  assert.deepEqual(owned("minimal", FULL).values, { summary: "S" });
  assert.deepEqual(owned("extended", FULL).values, { summary: "S" });
  assert.deepEqual(owned("complete", FULL).values.comments, [{ id: "1" }]);
});

test("owned keeps missing structured values as null, never as empty strings", () => {
  const empty = { key: "A-1", fields: {} };
  assert.deepEqual(owned("complete", empty).values.comments, null);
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

test("toMarkdown replaces tables with a pointer and falls back for unknown nodes", () => {
  const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [para(text("h"))] }, { type: "tableCell", content: [para(text("c"))] }] }] };
  assert.equal(toMarkdown(adf(table)), "[table: see Jira]");
  // any other node: its text children, or [see Jira] when it has none
  assert.equal(toMarkdown(adf({ type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [para(text("done thing"))] }] })), "done thing");
  assert.equal(toMarkdown(adf(para(text("a "), { type: "mysteryNode" }, text(" b")))), "a [see Jira] b");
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
  assert.ok(toMarkdown(tasks).includes("buy milk"), JSON.stringify(toMarkdown(tasks)));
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

test("makeTarget fills id, jql, level and note defaults and keeps valid values (kvl7.35)", () => {
  assert.deepEqual(makeTarget({}, 2), { id: "target-2", jql: "", level: "default", note: "" });
  assert.deepEqual(makeTarget({ id: "a", jql: "x", level: "complete", note: "n1" }, 0), { id: "a", jql: "x", level: "complete", note: "n1" });
  assert.equal(makeTarget({ level: "bogus" }, 0).level, "default");
});
