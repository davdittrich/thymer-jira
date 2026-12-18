"use strict";
var plugins = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // plugin.js
  var plugin_exports = {};
  __export(plugin_exports, {
    Plugin: () => Plugin,
    describe: () => describe,
    readConfig: () => readConfig
  });

  // src/issue.js
  var TOKENS = /* @__PURE__ */ new Set(["key", "summary", "status", "statuscategory", "assignee", "priority", "issuetype", "reporter", "resolution", "fixversion"]);
  var LEVELS = ["minimal", "extended", "complete"];
  var QUERY_LEVELS = ["default", ...LEVELS];
  var levelFromWord = /* @__PURE__ */ __name((word, levels = LEVELS) => word ? levels.find((l) => l.startsWith(word)) : void 0, "levelFromWord");
  function occurrences(template) {
    const seen = /* @__PURE__ */ new Map();
    for (const m of String(template ?? "").matchAll(/%([A-Za-z]+)%/g)) {
      if (!seen.has(m[1].toLowerCase())) seen.set(m[1].toLowerCase(), m[0]);
    }
    return [...seen.values()];
  }
  __name(occurrences, "occurrences");
  function normalizeSite(site) {
    const s = String(site ?? "").trim();
    if (!s) return "";
    const urlish = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) ? s : `https://${s}`;
    try {
      return new URL(urlish).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  __name(normalizeSite, "normalizeSite");
  var redact = /* @__PURE__ */ __name((text, token) => token ? String(text).split(token).join("***") : String(text ?? ""), "redact");
  function unknownTokens(template) {
    return occurrences(template).filter((token) => !TOKENS.has(token.slice(1, -1).toLowerCase()));
  }
  __name(unknownTokens, "unknownTokens");
  function tokenValue(issue, name) {
    const f = issue?.fields ?? {};
    switch (name) {
      case "key":
        return issue?.key ?? "";
      case "summary":
        return f.summary ?? "";
      case "status":
        return f.status?.name ?? "";
      case "statuscategory":
        return f.status?.statusCategory?.name ?? "";
      case "assignee":
        return f.assignee?.displayName ?? "";
      case "priority":
        return f.priority?.name ?? "";
      case "issuetype":
        return f.issuetype?.name ?? "";
      case "reporter":
        return f.reporter?.displayName ?? "";
      case "resolution":
        return f.resolution?.name ?? "";
      case "fixversion":
        return Array.isArray(f.fixVersions) ? f.fixVersions.map((v) => v?.name ?? "").filter(Boolean).join(", ") : "";
      default:
        return null;
    }
  }
  __name(tokenValue, "tokenValue");
  function render(template, issue) {
    return String(template ?? "").replace(/%([A-Za-z]+)%/g, (whole, name) => tokenValue(issue, String(name).toLowerCase()) ?? whole);
  }
  __name(render, "render");
  var NOT_FOUND = " (not found)";
  function linkTitle(issue, template) {
    const title = render(template, issue).replace(/[\r\n]+/g, " ");
    return title.endsWith(NOT_FOUND) ? `${title}\u200B` : title;
  }
  __name(linkTitle, "linkTitle");
  var TOKEN_FIELDS = /* @__PURE__ */ new Map([["fixversion", "fixVersions"], ["statuscategory", "status"]]);
  var SPECIAL_IDS = /* @__PURE__ */ new Set(["summary", "description", "comment"]);
  var DEFAULT_FIELDS = {
    minimal: [{ id: "summary", name: "Summary" }, { id: "status", name: "Status" }],
    extended: [{ id: "priority", name: "Priority" }, { id: "assignee", name: "Assignee" }, { id: "description", name: "Description" }],
    complete: [{ id: "comment", name: "Comments" }]
  };
  function levelFields(fields, level) {
    const sets = fields ?? DEFAULT_FIELDS;
    return LEVELS.slice(0, Math.max(0, LEVELS.indexOf(level)) + 1).flatMap((l) => sets[
      /** @type {"minimal" | "extended" | "complete"} */
      l
    ] ?? []);
  }
  __name(levelFields, "levelFields");
  function fieldsFor(level, template, fields) {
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
  __name(fieldsFor, "fieldsFor");
  var KEY = "[A-Z][A-Z0-9_]+-\\d+";
  var KEY_RE = new RegExp(`(?<![A-Z0-9_-])(${KEY})(?![A-Z0-9_-])`, "g");
  var BROWSE_RE = new RegExp(`^/browse/(${KEY})$`);
  var WHOLE_KEY_RE = new RegExp(`^${KEY}$`);
  var TEXT_URL_RE = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;
  var isIssueKey = /* @__PURE__ */ __name((k) => typeof k === "string" && WHOLE_KEY_RE.test(k), "isIssueKey");
  function urlKey(link, site) {
    const want = normalizeSite(site);
    if (!want || typeof link !== "string") return [];
    let url;
    try {
      url = new URL(link);
    } catch {
      return [];
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== want) return [];
    const m = BROWSE_RE.exec(url.pathname);
    return m ? [{ key: m[1], start: 0, end: 0 }] : [];
  }
  __name(urlKey, "urlKey");
  function keysOf(segment, site) {
    const seg = segment ?? {};
    if (seg.type === "linkobj") return urlKey(seg.text && typeof seg.text === "object" ? (
      /** @type {any} */
      seg.text.link
    ) : null, site);
    if (seg.type === "link") return urlKey(typeof seg.text === "string" ? seg.text : null, site);
    if (seg.type !== "text" || typeof seg.text !== "string") return [];
    const out = [];
    const urls = [...seg.text.matchAll(TEXT_URL_RE)].map((u) => [
      /** @type {number} */
      u.index,
      /** @type {number} */
      u.index + u[0].length
    ]);
    for (const m of seg.text.matchAll(KEY_RE)) if (!urls.some(([a, b]) => (
      /** @type {number} */
      m.index >= a && /** @type {number} */
      m.index < b
    ))) out.push({ key: (
      /** @type {string} */
      m[1]
    ), start: (
      /** @type {number} */
      m.index
    ), end: (
      /** @type {number} */
      m.index + m[1].length
    ) });
    return out;
  }
  __name(keysOf, "keysOf");
  var parseJiraTime = /* @__PURE__ */ __name((s) => Date.parse(String(s ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2")), "parseJiraTime");
  function formatJqlTime(epochMs, timeZone = "UTC") {
    const partsOf = /* @__PURE__ */ __name((tz) => {
      const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      const p = {};
      for (const part of fmt.formatToParts(new Date(epochMs))) p[part.type] = part.value;
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
    }, "partsOf");
    try {
      return partsOf(timeZone);
    } catch {
      return partsOf("UTC");
    }
  }
  __name(formatJqlTime, "formatJqlTime");
  function withUpdatedFilter(jql, since, order) {
    if (since == null || since === "") return jql;
    const q = String(jql ?? "");
    let inQuote = null;
    let cut = -1;
    for (let i = 0; i < q.length; i++) {
      const c = q[i];
      if (inQuote) {
        if (c === "\\") {
          i++;
          continue;
        }
        if (c === inQuote) inQuote = null;
        continue;
      }
      if (c === '"' || c === "'") {
        inQuote = c;
        continue;
      }
      if (cut < 0 && (i === 0 || /[\s)"']/.test(
        /** @type {string} */
        q[i - 1]
      )) && /^order\s+by(?!\w)/i.test(q.slice(i))) cut = i;
    }
    const body = (cut < 0 ? q : q.slice(0, cut)).trim();
    const suffix = order ? ` ${order}` : cut < 0 ? "" : ` ${q.slice(cut)}`;
    const filter = `updated >= "${since}"`;
    return body ? `(${body}) AND ${filter}${suffix}` : `${filter}${suffix}`;
  }
  __name(withUpdatedFilter, "withUpdatedFilter");
  function canonical(v) {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
      return out;
    }
    return v;
  }
  __name(canonical, "canonical");
  function fnv1a(text) {
    let h2 = 2166136261;
    for (const b of new TextEncoder().encode(text)) {
      h2 ^= b;
      h2 = Math.imul(h2, 16777619) >>> 0;
    }
    return h2.toString(16).padStart(8, "0");
  }
  __name(fnv1a, "fnv1a");
  var str = /* @__PURE__ */ __name((v) => typeof v === "string" ? v : "", "str");
  var setIdOf = /* @__PURE__ */ __name((list) => fnv1a(JSON.stringify(canonical(list))), "setIdOf");
  function fieldText(value) {
    const text = /* @__PURE__ */ __name((v) => {
      if (v == null) return "";
      if (typeof v === "string") return escapeMd(v);
      if (typeof v === "number" || typeof v === "boolean") return String(v);
      if (Array.isArray(v)) return v.map(text).filter(Boolean).join(", ");
      const o = (
        /** @type {any} */
        v
      );
      if (Array.isArray(o.content)) return toMarkdown(o);
      return text(o.displayName ?? o.name ?? o.value);
    }, "text");
    return text(value).replace(/\s*[\r\n]+\s*/g, " ").trim();
  }
  __name(fieldText, "fieldText");
  var fieldsMd = /* @__PURE__ */ __name((list, issue) => list.filter((f) => !SPECIAL_IDS.has(f.id)).map((f) => lineSafe(`${fieldText(f.name)}: ${fieldText(issue?.fields?.[f.id])}`)).join("\n\n"), "fieldsMd");
  function owned(level, issue, list = levelFields(void 0, level)) {
    const f = issue?.fields ?? {};
    const has = /* @__PURE__ */ __name((id) => list.some((x) => x.id === id), "has");
    const values = { summary: str(f.summary) };
    const hashed = { summary: values.summary, fields: list.filter((x) => !SPECIAL_IDS.has(x.id)).map((x) => [x.id, x.name, fieldText(f[x.id])]) };
    const parts = {};
    if (has("description")) {
      const description = f.description ?? null;
      hashed.description = description;
      parts.description = fnv1a(JSON.stringify(canonical(description)));
    }
    if (has("comment")) {
      const comments = Array.isArray(f.comment?.comments) ? f.comment.comments : null;
      values.comments = comments;
      const commentPart = { comments };
      if (comments && f.comment.total > comments.length) commentPart.commentTotal = f.comment.total;
      Object.assign(hashed, commentPart);
      parts.comments = fnv1a(JSON.stringify(canonical(commentPart)));
    }
    const hash = fnv1a(JSON.stringify(canonical(hashed)));
    return { hash, parts, stamp: [hash, parts.description ?? "", parts.comments ?? "", level, setIdOf(list)].join(" "), values };
  }
  __name(owned, "owned");
  function readStamp(text) {
    const [hash = "", description = "", comments = "", level = "", setId = ""] = typeof text === "string" ? text.split(" ") : [];
    const parts = {};
    if (description) parts.description = description;
    if (comments) parts.comments = comments;
    return { hash, parts, level: (
      /** @type {"minimal" | "extended" | "complete" | undefined} */
      LEVELS.includes(level) ? level : void 0
    ), setId };
  }
  __name(readStamp, "readStamp");
  function stale(row, level, fields) {
    if (!row?.level) return true;
    return LEVELS.indexOf(row.level) < LEVELS.indexOf(level) || row.setId !== setIdOf(levelFields(fields, row.level));
  }
  __name(stale, "stale");
  function resolveLevel(target, config) {
    return target.level === "default" ? config.level : target.level;
  }
  __name(resolveLevel, "resolveLevel");
  function showsCard(level) {
    return level !== "minimal";
  }
  __name(showsCard, "showsCard");
  function makeTarget(t, i) {
    return {
      id: typeof t.id === "string" && t.id ? t.id : `target-${i}`,
      jql: typeof t.jql === "string" ? t.jql : "",
      level: QUERY_LEVELS.includes(t.level) ? t.level : "default",
      note: typeof t.note === "string" ? t.note : ""
    };
  }
  __name(makeTarget, "makeTarget");
  function highestLevel(levels) {
    return (
      /** @type {"minimal" | "extended" | "complete"} */
      LEVELS[Math.max(0, ...levels.map((l) => LEVELS.indexOf(
        /** @type {string} */
        l
      )))]
    );
  }
  __name(highestLevel, "highestLevel");
  function plan(issues, rows, level, fields) {
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const out = [];
    for (const issue of issues) {
      const row = byKey.get(issue.key);
      const own = owned(level, issue, levelFields(fields, level));
      const redoPart = /* @__PURE__ */ __name((p) => !row?.parts?.[p] || row.parts[p] !== own.parts[p], "redoPart");
      const redo = { description: redoPart("description"), comments: redoPart("comments") };
      if (!row) out.push({ key: issue.key, action: "create", issue, owned: own, redo });
      else out.push({ key: issue.key, action: row.hash === own.hash && !stale(row, level, fields) ? "skip" : "update", issue, owned: own, redo });
    }
    return out;
  }
  __name(plan, "plan");
  function browseUrl(site, key) {
    return `https://${normalizeSite(site)}/browse/${key}`;
  }
  __name(browseUrl, "browseUrl");
  var resultSegments = /* @__PURE__ */ __name(({ title, url }) => [{ type: "linkobj", text: { link: url, title } }], "resultSegments");
  function linkify(segments, site, template, issues) {
    const out = [];
    const converted = /* @__PURE__ */ new Map();
    const pushLink = /* @__PURE__ */ __name((key) => {
      const title = linkTitle(issues.get(key), template);
      out.push({ type: "linkobj", text: { link: browseUrl(site, key), title } });
      converted.set(key, title);
    }, "pushLink");
    for (const seg of segments) {
      if (seg.type === "link") {
        const [m] = keysOf(seg, site);
        const issue = m ? issues.get(m.key) : void 0;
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
      const matches = keysOf(seg, site).filter((m) => issues.has(m.key));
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
  __name(linkify, "linkify");
  var MD_CAP = 1e4;
  var MAX_DEPTH = 30;
  var TRUNCATED_NOTE = "\u2026 [truncated, see Jira]";
  var OMITTED_ROOM = 80;
  var ESCAPE_RE = /[\\`*_[\]<>#|~]/g;
  var escapeMd = /* @__PURE__ */ __name((s) => String(s ?? "").replace(ESCAPE_RE, "\\$&").replace(/!$/, "\\!"), "escapeMd");
  var isHttpUrl = /* @__PURE__ */ __name((u) => /^https?:\/\//i.test(String(u ?? "").trim()), "isHttpUrl");
  var encodeTarget = /* @__PURE__ */ __name((u) => String(u).trim().replace(
    /[\s<>()]/g,
    /** @param {string} c */
    (c) => c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c)
  ), "encodeTarget");
  function codeFence(raw) {
    let run = 0;
    for (const m of raw.matchAll(/`+/g)) run = Math.max(run, m[0].length);
    const fence = "`".repeat(run + 1);
    const pad = /^`|`$/.test(raw) ? " " : "";
    return fence + pad + raw + pad + fence;
  }
  __name(codeFence, "codeFence");
  var hasCode = /* @__PURE__ */ __name((n) => n?.type === "codeBlock" || (n?.content ?? []).some(hasCode), "hasCode");
  function hasText(n) {
    if (!n || typeof n !== "object") return false;
    if (n.type === "text") return true;
    return (n.content ?? []).some(hasText);
  }
  __name(hasText, "hasText");
  function renderNode(node, depth = 0) {
    if (depth > MAX_DEPTH) return ["[see Jira]"];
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
        const pad = node.type === "orderedList" ? "1. " : "- ";
        const out = [];
        for (const item of node.content ?? []) {
          if (item?.type !== "listItem") continue;
          const lines = (item.content ?? []).map((c) => renderNode(c, depth + 1).join("\n")).join("\n").split("\n");
          if (lines[0] === "" && lines.length > 1) lines[0] = "\u200B";
          else if (lines[0].startsWith("```")) lines.unshift("\u200B");
          for (let i = 1; i < lines.length; i++) lines[i] = "  " + lines[i];
          out.push(pad + lines.join("\n"));
        }
        return [out.join("\n")];
      }
      case "codeBlock": {
        const raw = [];
        for (const t of node.content ?? []) if (t?.type === "text") raw.push(String(t.text ?? ""));
        const text = raw.join("");
        let len = 3;
        for (const line of text.split("\n")) {
          const run = closingRun(line, 0);
          if (run) len = Math.max(len, run + 1);
        }
        const fence = "`".repeat(len);
        const lang = typeof attrs.language === "string" ? attrs.language.replace(/[^\w+-]/g, "") : "";
        return [fence + lang + "\n" + text + "\n" + fence];
      }
      case "blockquote": {
        return [(node.content ?? []).flatMap((child) => {
          const md = renderNode(child, depth + 1).join("\n");
          return hasCode(child) ? [md] : md.split("\n").map((line) => `> ${line}`);
        }).join("\n")];
      }
      case "mention":
      case "emoji":
      case "status":
      case "date":
      case "inlineCard":
      case "blockCard":
        return [blockText([node])];
      // the one rendering of every inline node lives in inlineText (thymer-jira-a85)
      case "table":
        return ["[table: see Jira]"];
      case "media":
      case "mediaSingle":
        return ["[attachment: see Jira]"];
      // once per mediaSingle: its children are never walked
      case "mediaGroup": {
        const inner = [];
        for (const child of node.content ?? []) for (const b of renderNode(child, depth + 1)) inner.push(b);
        return [inner.join("\n")];
      }
      default: {
        if (node?.type === "text") return [blockText([node])];
        if ((node?.content ?? []).some((c) => c?.type === "text")) return [blockText(node.content)];
        if (hasText(node)) {
          const out = [];
          for (const child of node.content ?? []) for (const b of renderNode(child, depth + 1)) out.push(b);
          return out;
        }
        return ["[see Jira]"];
      }
    }
  }
  __name(renderNode, "renderNode");
  function styleOf(n) {
    const marks = Array.isArray(n.marks) ? n.marks : [];
    const has = /* @__PURE__ */ __name((t) => marks.some((m) => m?.type === t), "has");
    if (has("code")) return "code";
    const href = String(marks.find((m) => m?.type === "link")?.attrs?.href ?? "");
    if (has("link") && isHttpUrl(href)) return `link:${href}`;
    if (has("strong")) return "**";
    if (has("em")) return "_";
    return "";
  }
  __name(styleOf, "styleOf");
  function styled(style, raw) {
    if (style === "code") return codeFence(raw);
    const s = escapeMd(raw);
    if (style.startsWith("link:")) return `[${s}](${encodeTarget(style.slice(5))})`;
    const core = s.trim();
    if (!style || core === "") return s;
    return s.slice(0, s.length - s.trimStart().length) + style + core + style + s.slice(s.trimEnd().length);
  }
  __name(styled, "styled");
  function inlineText(content, depth = 0) {
    const out = [];
    let run = null;
    const flush = /* @__PURE__ */ __name(() => {
      if (run) out.push(styled(run.style, run.raw));
      run = null;
    }, "flush");
    for (const n of content ?? []) {
      if (n?.type === "text") {
        const style = styleOf(n);
        if (run && run.style === style) run.raw += String(n.text ?? "");
        else {
          flush();
          run = { style, raw: String(n.text ?? "") };
        }
        continue;
      }
      flush();
      switch (n?.type) {
        case "hardBreak":
          out.push("\n");
          break;
        case "mention":
        case "emoji":
        case "status":
          out.push(escapeMd(n.attrs?.text ?? ""));
          break;
        case "date": {
          const d = new Date(Number(n.attrs?.timestamp));
          out.push(Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : "");
          break;
        }
        case "inlineCard":
        case "blockCard": {
          const url = String(n.attrs?.url ?? "");
          out.push(url ? isHttpUrl(url) ? `[${escapeMd(url)}](${encodeTarget(url)})` : escapeMd(url) : "");
          break;
        }
        default: {
          if (depth > MAX_DEPTH) out.push("[see Jira]");
          else if (hasText(n)) out.push(inlineText(n.content, depth + 1));
          else out.push("[see Jira]");
        }
      }
    }
    flush();
    return out.join("");
  }
  __name(inlineText, "inlineText");
  function blockText(content) {
    return lineSafe(inlineText(content));
  }
  __name(blockText, "blockText");
  function lineSafe(s) {
    return s.replace(/^[ \t]+/, "").replace(/^( {0,3})([-+=])/gm, "$1\\$2").replace(/^( {0,3}\d{1,9})([.)])/gm, "$1\\$2");
  }
  __name(lineSafe, "lineSafe");
  function closingRun(line, indent) {
    const m = /^( *)(`{3,})\s*$/.exec(line);
    return m && m[1].length >= indent && m[1].length - indent <= 3 ? m[2].length : 0;
  }
  __name(closingRun, "closingRun");
  function openFence(md) {
    let open = null;
    let at = 0;
    for (const line of md.split("\n")) {
      const m = /^( *)(`{3,})/.exec(line);
      if (m && !open) open = { len: m[2].length, indent: m[1], at };
      else if (m && open && closingRun(line, open.indent.length) >= open.len) open = null;
      at += line.length + 1;
    }
    return open;
  }
  __name(openFence, "openFence");
  function capMarkdown(full, cap = MD_CAP) {
    if (full.length <= cap) return full;
    const reserve = TRUNCATED_NOTE.length + 1;
    const head = /* @__PURE__ */ __name((n) => full.slice(0, n).replace(/[\uD800-\uDBFF]$/, ""), "head");
    let cut = head(cap - reserve);
    const open = openFence(cut);
    if (open) {
      const n = cap - reserve - open.len - open.indent.length - 1;
      cut = n >= open.at + open.indent.length + open.len ? head(n) + "\n" + open.indent + "`".repeat(open.len) : head(open.at).replace(/\n+$/, "");
    }
    return cut ? `${cut}
${TRUNCATED_NOTE}` : TRUNCATED_NOTE;
  }
  __name(capMarkdown, "capMarkdown");
  function toMarkdown(adf) {
    if (!adf || typeof adf !== "object" || !Array.isArray(adf.content)) return "";
    const blocks = [];
    for (const node of adf.content) for (const block of renderNode(node)) if (block !== "") blocks.push(block);
    return capMarkdown(blocks.join("\n\n"));
  }
  __name(toMarkdown, "toMarkdown");
  function formatComments(comments, timeZone = "UTC", total = 0) {
    const list = Array.isArray(comments) ? [...comments].sort((a, b) => (parseJiraTime(b?.created) || 0) - (parseJiraTime(a?.created) || 0)) : [];
    if (!list.length) return "No comments.";
    const parts = [];
    let len = 0;
    for (const c of list) {
      const author = typeof c?.author?.displayName === "string" && c.author.displayName ? escapeMd(c.author.displayName.replace(/[\r\n]+/g, " ")) : "Unknown";
      const when = formatJqlTime(parseJiraTime(c?.created) || 0, timeZone);
      const entry = `### ${author} \u2014 ${when}

${toMarkdown(c?.body)}`;
      if (len + entry.length > MD_CAP) {
        if (!parts.length) parts.push(capMarkdown(entry));
        break;
      }
      parts.push(entry);
      len += entry.length + 2;
    }
    const all = Math.max(total, list.length);
    if (parts.length === all) return parts.join("\n\n");
    while (parts.length > 1 && parts.join("\n\n").length + OMITTED_ROOM > MD_CAP) parts.pop();
    const shown = capMarkdown(parts.join("\n\n"), MD_CAP - OMITTED_ROOM);
    const omitted = all - parts.length;
    return `${shown}

_${omitted} older comment${omitted === 1 ? " is" : "s are"} not shown; see Jira._`;
  }
  __name(formatComments, "formatComments");

  // src/device.js
  var AUTH_KEY = "davdittrich.jira.auth";
  function readAuth() {
    try {
      const a = JSON.parse(localStorage.getItem(AUTH_KEY) ?? "null");
      if (!a || typeof a.site !== "string" || typeof a.token !== "string" || !a.token) return null;
      const cloudId = typeof a.cloudId === "string" && a.cloudId ? a.cloudId : void 0;
      return { site: a.site, token: a.token, cloudId };
    } catch {
      return null;
    }
  }
  __name(readAuth, "readAuth");
  function writeAuth(auth) {
    localStorage.setItem(AUTH_KEY, JSON.stringify({ site: auth.site, token: auth.token, cloudId: auth.cloudId ?? "" }));
  }
  __name(writeAuth, "writeAuth");
  var clears = 0;
  var clearAuth = /* @__PURE__ */ __name(() => {
    clears++;
    localStorage.removeItem(AUTH_KEY);
  }, "clearAuth");
  var clearCount = /* @__PURE__ */ __name(() => clears, "clearCount");
  function replaceAuth(expected, next, since = clears) {
    if (since !== clears) return false;
    const cur = readAuth();
    if (JSON.stringify(cur && !expected?.cloudId ? { ...cur, cloudId: void 0 } : cur) !== JSON.stringify(expected)) return false;
    if (next) writeAuth(next);
    else clearAuth();
    return true;
  }
  __name(replaceAuth, "replaceAuth");
  function identityChanged(stored, site, token, cloudId) {
    if (!stored || normalizeSite(stored.site) !== site || stored.token !== token) return true;
    return cloudId !== void 0 && (cloudId ?? "") !== (stored.cloudId ?? "");
  }
  __name(identityChanged, "identityChanged");
  var CLEARED_MSG = "Token cleared on this device.";

  // src/jira.js
  var MIN_GAP_MS = 100;
  var TIMEOUT_MS = 15e3;
  var RETRY_AFTER_CAP_MS = 6e5;
  var COOLDOWN_FLOOR_MS = 6e4;
  function cooldownMs(e) {
    return Math.min(Math.max(e.retryAfterMs ?? COOLDOWN_FLOOR_MS, COOLDOWN_FLOOR_MS), RETRY_AFTER_CAP_MS);
  }
  __name(cooldownMs, "cooldownMs");
  var GATEWAY_ORIGIN = "https://api.atlassian.com";
  var PAGE_SIZE = 100;
  var JITTER_MAX_MS = 2e3;
  var JiraError = class extends Error {
    static {
      __name(this, "JiraError");
    }
    /**
     * @param {Kind} kind
     * @param {string} message must already be redacted; construct it through the client's fail()
     * @param {{ status?: number, retryAfterMs?: number }} [extra]
     */
    constructor(kind, message, extra = {}) {
      super(message);
      this.name = "JiraError";
      this.kind = kind;
      if (extra.status !== void 0) this.status = extra.status;
      if (extra.retryAfterMs !== void 0) this.retryAfterMs = extra.retryAfterMs;
    }
  };
  var isCancelled = /* @__PURE__ */ __name((e) => e instanceof JiraError && e.kind === "cancelled", "isCancelled");
  var realSleep = /* @__PURE__ */ __name((ms) => new Promise((resolve) => setTimeout(resolve, ms)), "realSleep");
  async function connect(o) {
    const token = o.token;
    const doFetch = o.fetch ?? /** @type {FetchLike} */
    globalThis.fetch;
    const now = o.now ?? Date.now;
    const sleep = o.sleep ?? realSleep;
    const host = normalizeSite(o.site);
    const fail = /* @__PURE__ */ __name((kind, text, extra) => new JiraError(kind, redact(text, token), extra), "fail");
    const pace = o.pace ?? { at: -Infinity, tail: (
      /** @type {Promise<unknown>} */
      Promise.resolve()
    ) };
    const who = `${host}
${token}`;
    async function send(url, origin, auth) {
      const where = url.split("?")[0].replace(/^https:\/\/api\.atlassian\.com\/ex\/jira\/[^/]+/, "");
      const at = Math.max(now(), pace.at + MIN_GAP_MS);
      pace.at = at;
      if (at > now()) await sleep(at - now());
      pace.at = Math.max(pace.at, now());
      if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled before the request`);
      let res;
      let text = "";
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      const watch = o.cancelled ? setInterval(() => {
        if (o.cancelled?.()) ctrl.abort();
      }, 250) : void 0;
      try {
        res = await doFetch(url, {
          method: "GET",
          headers: auth ? { accept: "application/json", authorization: `Bearer ${token}` } : { accept: "application/json" },
          redirect: "error",
          signal: ctrl.signal
        });
        text = await res.text();
      } catch (e) {
        if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled while the request ran`);
        const name = (
          /** @type {any} */
          e?.name
        );
        if (name === "TimeoutError" || name === "AbortError") throw fail("network", `GET ${where}: timeout after ${TIMEOUT_MS} ms`);
        throw fail("network", `GET ${where}: ${e instanceof TypeError ? e.message : "request failed"}`);
      } finally {
        clearTimeout(timer);
        clearInterval(watch);
      }
      const retryAfterOf = /* @__PURE__ */ __name(() => {
        const after = res.headers.get("retry-after");
        if (after === null) return void 0;
        const ms = /^\d+$/.test(after.trim()) ? Number(after.trim()) * 1e3 : Date.parse(after) - now();
        return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS) : void 0;
      }, "retryAfterOf");
      if (o.cancelled?.()) throw fail("cancelled", `GET ${where}: the client was cancelled while the request ran`, res.ok ? void 0 : { status: res.status, retryAfterMs: retryAfterOf() });
      if (res.redirected || res.url && new URL(res.url).origin !== origin) throw fail("network", `GET ${where}: the answer came from another origin`);
      let data = null;
      let parsed = true;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          parsed = false;
        }
      }
      if (!parsed && res.ok) throw fail("invalid-reply", `GET ${where}: the answer is not JSON`);
      if (res.ok) return data;
      const s = res.status;
      const reasons = typeof data?.message === "string" ? [data.message] : [...Array.isArray(data?.errorMessages) ? data.errorMessages : [], ...Object.values(data?.errors ?? {})].filter((m) => typeof m === "string");
      const detail = reasons.length ? `: ${redact(reasons.join("; "), token).slice(0, 200)}` : "";
      if (s === 429) {
        throw fail("rate", `GET ${where}: HTTP 429${detail}`, { status: s, retryAfterMs: retryAfterOf() });
      }
      const kind = (
        /** @type {Kind} */
        s === 400 || s === 413 || s === 414 ? "bad-request" : s === 401 ? "auth" : s === 403 ? "forbidden" : s === 404 ? "missing" : s >= 500 ? "server" : "invalid-reply"
      );
      throw fail(kind, `GET ${where}: HTTP ${s}${detail}`, s >= 500 ? { status: s, retryAfterMs: retryAfterOf() } : { status: s });
    }
    __name(send, "send");
    async function get(cloudId2, path, query) {
      const url = `${GATEWAY_ORIGIN}/ex/jira/${encodeURIComponent(cloudId2)}${path}${query.size ? `?${query}` : ""}`;
      const run = pace.tail.then(async () => {
        const until = pace.untilFor === who ? pace.until ?? 0 : 0;
        if (now() < until && !o.cancelled?.()) throw fail("rate", `GET ${path}: the gateway asked to wait`, { retryAfterMs: until - now() });
        for (let attempt = 0; ; attempt++) {
          try {
            return await send(url, GATEWAY_ORIGIN, true);
          } catch (e) {
            const retryable = e instanceof JiraError && (e.kind === "server" || e.kind === "network") && e.retryAfterMs === void 0;
            if (!retryable || attempt >= 1) {
              if (e instanceof JiraError && e.status !== void 0 && (e.status === 429 || e.status >= 500)) {
                pace.until = Math.max(pace.untilFor === who ? pace.until ?? 0 : 0, now() + cooldownMs(e));
                pace.untilFor = who;
              }
              throw e;
            }
            await sleep(Math.random() * JITTER_MAX_MS);
          }
        }
      });
      pace.tail = run.then(() => {
      }, () => {
      });
      return run;
    }
    __name(get, "get");
    let cloudId = o.cloudId ?? "";
    if (!cloudId) {
      if (!host) throw fail("cloud-id", "connect: no site to look the cloud ID up at");
      let info;
      try {
        info = await send(`https://${host}/_edge/tenant_info`, `https://${host}`, false);
      } catch (e) {
        if (isCancelled(e)) throw e;
        throw fail("cloud-id", e instanceof Error ? e.message : "the cloud ID lookup failed");
      }
      const found = info && typeof info.cloudId === "string" ? info.cloudId : "";
      if (!found) throw fail("cloud-id", `GET https://${host}/_edge/tenant_info: the reply has no cloudId`);
      cloudId = found;
    }
    if (cloudId === "." || cloudId === "..") throw fail("cloud-id", "connect: the cloud ID is not a valid path segment");
    async function newestComments(key, capped) {
      const path = `/rest/api/3/issue/${encodeURIComponent(key)}/comment`;
      let data;
      try {
        data = await get(cloudId, path, new URLSearchParams({ orderBy: "-created", maxResults: "100" }));
      } catch (e) {
        if (e instanceof JiraError && (e.kind === "forbidden" || e.kind === "missing")) return capped;
        throw e;
      }
      if (!Array.isArray(data?.comments)) throw fail("invalid-reply", `GET ${path}: the reply has no comments array`);
      return data;
    }
    __name(newestComments, "newestComments");
    return {
      cloudId,
      /** The live stop signal this client was built with (F-ffcc3f16a2): refresh.js checks it between writes. */
      cancelled: o.cancelled ?? (() => false),
      /** The account behind the token, with its timeZone. */
      me: /* @__PURE__ */ __name(async () => {
        const me = await get(cloudId, "/rest/api/3/myself", new URLSearchParams());
        if (typeof me?.accountId !== "string") throw fail("invalid-reply", "GET /rest/api/3/myself: the reply has no accountId");
        return me;
      }, "me"),
      /** The site's Jira fields, system and custom: GET /rest/api/3/field. Settings resolves a typed name or id against it; a team-managed custom field may be missing from it. @returns {Promise<Array<{ id: string, name: string }>>} */
      fields: /* @__PURE__ */ __name(async () => {
        const data = await get(cloudId, "/rest/api/3/field", new URLSearchParams());
        if (!Array.isArray(data)) throw fail("invalid-reply", "GET /rest/api/3/field: the reply is not an array");
        return data.filter((f) => typeof f?.id === "string" && typeof f?.name === "string").map((f) => ({ id: f.id, name: f.name }));
      }, "fields"),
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
        let pageToken;
        const seenTokens = /* @__PURE__ */ new Set();
        for (; ; ) {
          const query = new URLSearchParams({ jql, fields: fields.join(","), maxResults: String(PAGE_SIZE) });
          if (pageToken) query.set("nextPageToken", pageToken);
          const data = await get(cloudId, "/rest/api/3/search/jql", query);
          if (!Array.isArray(data?.issues)) throw fail("invalid-reply", "GET /rest/api/3/search/jql: the reply has no issues array");
          if (!data.issues.every((i) => typeof i?.key === "string" && i.key)) throw fail("invalid-reply", "GET /rest/api/3/search/jql: an issue has no key");
          for (const issue of data.issues) {
            const c = fields.includes("comment") && seen++ < (opts.max ?? Infinity) ? issue.fields?.comment : null;
            if (c && c.total > c.comments?.length) issue.fields.comment = opts.known?.(issue) ?? await newestComments(issue.key, c);
            yield issue;
          }
          const next = typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : void 0;
          if (!next && data.isLast === false) throw fail("invalid-reply", "GET /rest/api/3/search/jql: the page says more follow but carries no nextPageToken");
          if (!next || data.isLast) return;
          if (seenTokens.has(next)) throw fail("invalid-reply", `GET /rest/api/3/search/jql: the page token ${next.slice(0, 40)} came back a second time`);
          seenTokens.add(next);
          pageToken = next;
        }
      }
    };
  }
  __name(connect, "connect");

  // src/settings.js
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    Object.assign(el, props);
    el.append(...kids);
    return el;
  }
  __name(h, "h");
  var levelOptions = /* @__PURE__ */ __name((levels = LEVELS) => levels.map((l) => (
    /** @type {[string, string]} */
    [l, l]
  )), "levelOptions");
  function cloudIdToSave(stored, site, typed, openCloudId) {
    const sameSite = stored !== null && normalizeSite(stored.site) === site;
    return sameSite ? typed || stored?.cloudId || "" : typed !== openCloudId ? typed : "";
  }
  __name(cloudIdToSave, "cloudIdToSave");
  function resolveFieldEntries(text, known) {
    const list = [];
    const warnings = [];
    for (const entry of entriesOf(text)) {
      const hit = known.find((f) => f.id === entry) ?? known.find((f) => f.name.toLowerCase() === entry.toLowerCase());
      if (hit) list.push({ id: hit.id, name: hit.name });
      else if (/^customfield_\d+$/.test(entry)) {
        list.push({ id: entry, name: entry });
        warnings.push(`${entry} is not in the field list of this site and is kept as typed`);
      } else return { refused: entry };
    }
    return { list, warnings };
  }
  __name(resolveFieldEntries, "resolveFieldEntries");
  var entriesOf = /* @__PURE__ */ __name((text) => text.split(",").map((e) => e.trim()).filter(Boolean), "entriesOf");
  function resetIdentity(session, stored, site, token, cloudId) {
    if (!identityChanged(stored, site, token, cloudId)) return;
    session.timeZone = null;
    session.issueCache.clear();
    session.notFound.clear();
  }
  __name(resetIdentity, "resetIdentity");
  async function openSettings(owner, panel, session) {
    const root = panel.getElement();
    if (!root) return;
    panel.setTitle("Jira");
    const auth = readAuth();
    const base = owner.cfg();
    const cfg = { ...base, targets: base.targets.map((t) => ({ ...t })) };
    const field = /* @__PURE__ */ __name((label, input2) => h("label", { style: "display:block;margin:8px 0" }, `${label} `, input2), "field");
    const input = /* @__PURE__ */ __name((props, on) => {
      const el = (
        /** @type {HTMLInputElement} */
        h("input", props)
      );
      el.oninput = () => on(el.value);
      return el;
    }, "input");
    const select = /* @__PURE__ */ __name((options, value, on, label) => {
      const el = (
        /** @type {HTMLSelectElement} */
        h("select", { ariaLabel: label }, ...options.map(([v, t]) => h("option", { value: v, textContent: t, selected: v === value })))
      );
      el.onchange = () => on(el.value);
      return el;
    }, "select");
    const siteInput = (
      /** @type {HTMLInputElement} */
      h("input", { type: "text", value: cfg.site || auth?.site || "", placeholder: "<site>.atlassian.net", ariaLabel: "Site" })
    );
    const tokenInput = (
      /** @type {HTMLInputElement} */
      h("input", { type: "password", autocomplete: "off", placeholder: auth ? "stored on this device; type to replace" : "API token", ariaLabel: "API token" })
    );
    const cloudIdInput = (
      /** @type {HTMLInputElement} */
      h("input", { type: "text", value: auth?.cloudId ?? "", placeholder: "looked up by Test connection, or paste it", ariaLabel: "Cloud ID" })
    );
    let openCloudId = auth?.cloudId ?? "";
    const showStored = /* @__PURE__ */ __name(() => {
      const now = readAuth();
      cloudIdInput.value = now?.cloudId ?? "";
      openCloudId = cloudIdInput.value;
      clearButton.hidden = !now;
    }, "showStored");
    const templateInput = input({ type: "text", value: cfg.template, ariaLabel: "Template" }, () => drawPreview());
    const preview = h("p", { style: "margin:2px 0 8px 76px;color:#888" });
    let level = LEVELS.includes(cfg.level) ? cfg.level : "minimal";
    const levelSelect = select(levelOptions(), level, (v) => level = /** @type {Level} */
    v, "Default level");
    const storedFields = base.fields ?? DEFAULT_FIELDS;
    const openText = Object.fromEntries(LEVELS.map((l) => [l, storedFields[
      /** @type {Level} */
      l
    ].map((f) => f.name).join(", ")]));
    const fieldInputs = Object.fromEntries(LEVELS.map((l) => [l, input({ type: "text", value: openText[l], placeholder: "Jira field names or ids, comma-separated", ariaLabel: `Fields ${l}` }, () => drawFieldPreview())]));
    const fieldPreview = h("p", { style: "margin:2px 0 8px 0;color:#888;white-space:pre-line" });
    const drawFieldPreview = /* @__PURE__ */ __name(() => {
      const lines = [];
      let upTo = [];
      for (const l of LEVELS) {
        upTo = [...upTo, ...entriesOf(fieldInputs[l].value)];
        lines.push(`${l}: ${upTo.join(", ")}`);
      }
      fieldPreview.textContent = lines.join("\n");
    }, "drawFieldPreview");
    drawFieldPreview();
    const targets = cfg.targets;
    const openIds = new Set(targets.map((t) => t.id));
    const rowsBox = h("div");
    const drawRows = /* @__PURE__ */ __name(() => {
      rowsBox.replaceChildren(...targets.map((t, i) => {
        return h(
          "div",
          { style: "margin:6px 0;padding:6px;border:1px solid #8884" },
          field("JQL", input({ type: "text", value: t.jql, placeholder: "project = DEMO AND updated >= ...", ariaLabel: "JQL" }, (v) => t.jql = v)),
          field("Level", select(levelOptions(QUERY_LEVELS), t.level, (v) => t.level = /** @type {Target["level"]} */
          v, "Target level")),
          field("Note", h("span", { ariaLabel: "Result note", textContent: t.note ? owner.noteName(t.note) || "Missing note" : "No note chosen" })),
          h("button", { textContent: "Use the open note", onclick: /* @__PURE__ */ __name(() => {
            const guid = owner.openNote();
            if (!guid) return say("There is no open note: open the note for this query, then reopen Settings.");
            t.note = guid;
            drawRows();
          }, "onclick") }),
          h("button", { textContent: "Remove", onclick: /* @__PURE__ */ __name(() => {
            targets.splice(i, 1);
            drawRows();
          }, "onclick") })
        );
      }));
    }, "drawRows");
    drawRows();
    const status = h("p", { role: "status", style: "margin:8px 0" });
    const say = /* @__PURE__ */ __name((text, tone) => {
      status.textContent = text;
      owner.setStatus(text, tone);
    }, "say");
    const drawPreview = /* @__PURE__ */ __name(() => {
      preview.textContent = session.lastIssue ? render(templateInput.value, session.lastIssue) : "(a preview appears here once a ticket has been synced)";
    }, "drawPreview");
    drawPreview();
    let busy = false;
    const action = /* @__PURE__ */ __name((label, busyLabel, fn) => {
      const btn = (
        /** @type {HTMLButtonElement} */
        h("button", { textContent: label })
      );
      btn.onclick = () => void (async () => {
        if (busy) return;
        busy = true;
        btn.disabled = true;
        btn.textContent = busyLabel;
        try {
          await fn();
        } finally {
          busy = false;
          btn.disabled = false;
          btn.textContent = label;
        }
      })();
      return btn;
    }, "action");
    const testButton = action("Test connection", "Testing\u2026", async () => {
      const site = normalizeSite(siteInput.value);
      const stored = readAuth();
      const since = clearCount();
      const tok = tokenInput.value.trim() || stored?.token || "";
      if (!site || !tok) return say("Enter the site and a token first.");
      try {
        const jira = await owner.buildJira({ site, token: tok, cloudId: cloudIdToSave(stored, site, cloudIdInput.value.trim(), openCloudId) || void 0 });
        const me = await jira.me();
        if (!replaceAuth(stored, { site, token: tok, cloudId: jira.cloudId }, since)) return say("The stored token changed during the test; nothing was stored.");
        resetIdentity(session, stored, site, tok, jira.cloudId);
        session.authHalt = false;
        showStored();
        say(`Connected as ${me?.displayName || me?.accountId || "unknown account"}.`, "ok");
      } catch (e) {
        if (e instanceof JiraError && e.kind === "cloud-id") say("Could not find the cloud ID automatically \u2014 paste it into the Cloud ID field, then test again.");
        else say(owner.describe(e));
      }
    });
    const clearButton = (
      /** @type {HTMLButtonElement} */
      h("button", {
        textContent: "Clear token",
        hidden: !auth,
        onclick: /* @__PURE__ */ __name(() => {
          clearAuth();
          tokenInput.value = "";
          showStored();
          say(CLEARED_MSG, "ok");
        }, "onclick")
      })
    );
    const saveButton = action("Save", "Saving\u2026", async () => {
      const site = normalizeSite(siteInput.value);
      if (!site) return say("Enter the site first.");
      const stored = readAuth();
      const newToken = tokenInput.value.trim();
      const tok = newToken || stored?.token || "";
      if (!tok) return say("Enter the API token to save.");
      const kept = [...targets, ...owner.storedTargets().filter((t) => !openIds.has(t.id))].filter((t) => t.jql.trim() || t.note);
      if (kept.some((t) => !t.jql.trim() || !t.note)) return say("A target is missing its JQL query or its note \u2014 complete it or press Remove before saving.");
      const seenNotes = /* @__PURE__ */ new Set();
      for (const t of kept) {
        if (seenNotes.has(t.note)) return say("Two sync targets share one note \u2014 give each target its own note before saving.");
        seenNotes.add(t.note);
      }
      const cloudId = cloudIdToSave(stored, site, cloudIdInput.value.trim(), openCloudId);
      const fields = { ...storedFields };
      const fieldWarnings = [];
      const changed = LEVELS.filter((l) => fieldInputs[l].value !== openText[l]);
      if (changed.length) {
        let known;
        try {
          known = await (await owner.buildJira({ site, token: tok, cloudId: cloudId || void 0 })).fields();
        } catch (e) {
          return say(owner.describe(e));
        }
        for (const l of changed) {
          const got = resolveFieldEntries(fieldInputs[l].value, known);
          if ("refused" in got) return say(`"${got.refused}" is not a Jira field of this site (level ${l}); use a field name or id from Jira.`);
          fields[
            /** @type {Level} */
            l
          ] = got.list;
          fieldWarnings.push(...got.warnings);
        }
      }
      try {
        writeAuth({ site, token: tok, cloudId });
      } catch {
        return say("The token was not stored on this device; nothing was saved.");
      }
      const written = readAuth();
      const restoreAuth = /* @__PURE__ */ __name(() => {
        try {
          replaceAuth(written, stored);
        } catch {
        }
      }, "restoreAuth");
      let okSaved;
      try {
        okSaved = await owner.saveSettings({ site, template: templateInput.value, level, targets: kept, fields });
      } catch (e) {
        restoreAuth();
        return say(owner.describe(e));
      }
      if (!okSaved) {
        restoreAuth();
        return say("Thymer refused to save the configuration; the settings stay as they were. A note emptied by this Save fills again with the next round, or with Jira: Refresh now.");
      }
      showStored();
      resetIdentity(session, stored, site, tok, cloudId);
      if (newToken) session.authHalt = false;
      const unk = unknownTokens(templateInput.value);
      const warnings = [...unk.length ? [`${unk.join(", ")} is not a known token and renders as itself.`] : [], ...fieldWarnings];
      say(warnings.length ? `Saved. Warning: ${warnings.join(" ")}` : "Settings saved.", warnings.length ? "problem" : "ok");
      tokenInput.value = "";
    });
    root.replaceChildren(
      h("h3", { textContent: "Jira" }),
      field("Site", siteInput),
      field("API token", tokenInput),
      field("Cloud ID", cloudIdInput),
      field("Template", templateInput),
      preview,
      field("Default level", levelSelect),
      h("h4", { textContent: "Fields per level" }),
      h("p", { style: "margin:2px 0;color:#888", textContent: "Each level lists the Jira fields it adds to the level below, as names or ids, comma-separated." }),
      ...LEVELS.map((l) => field(l, fieldInputs[l])),
      fieldPreview,
      h("h4", { textContent: "Sync targets" }),
      rowsBox,
      h("button", { textContent: "Add target", onclick: /* @__PURE__ */ __name(() => {
        targets.push(makeTarget({ id: crypto.randomUUID() }, targets.length));
        drawRows();
      }, "onclick") }),
      testButton,
      clearButton,
      saveButton,
      status,
      h("p", { style: "color:#888", textContent: "The token is stored in this device's browser storage. Other plugins in this workspace can read it." })
    );
  }
  __name(openSettings, "openSettings");

  // node_modules/thymer-line-commands/linecommands.js
  var VERSION = 2;
  var registry = /* @__PURE__ */ __name(() => (
    /** @type {Registry} */
    /** @type {any} */
    globalThis[/* @__PURE__ */ Symbol.for("thymer.lineCommands")]
  ), "registry");
  var LINE = /^!(?:([a-z][a-z0-9-]*)(?: (.*))?)?$/;
  var NAME = /^[a-z][a-z0-9-]*$/;
  var NOT_TYPED = /* @__PURE__ */ new Set(["transclusion", "ref", "query", "image", "file", "media", "artifact", "table", "table-row", "table-cell", "app", "gplugin", "document", "error"]);
  var CLAIM_MS = 1e4;
  function parse(segments) {
    if (!Array.isArray(segments)) return null;
    let text = "";
    for (const s of segments) {
      if (s?.type !== "text") return null;
      text += String(s.text ?? "");
    }
    const m = LINE.exec(text);
    return m ? { name: m[1] ?? null, args: (m[2] ?? "").trim() } : null;
  }
  __name(parse, "parse");
  var live = /* @__PURE__ */ __name((reg, c, asker) => Boolean(c && !c.gone && reg.copies.get(c.plugin) === c && c.workspace === asker.workspace), "live");
  function prune(claimed, now) {
    for (const [guid, end] of claimed) {
      if (end === Infinity) continue;
      if (now - end > CLAIM_MS) claimed.delete(guid);
      else break;
    }
  }
  __name(prune, "prune");
  async function handle(ev, copy) {
    const reg = registry();
    const guid = ev.lineItemGuid;
    if (!ev.source?.isLocal || !guid || !live(reg, copy, copy)) return;
    const e = (
      /** @type {any} */
      ev
    );
    if (e.type != null && NOT_TYPED.has(e.type)) return;
    prune(reg.claimed, performance.now());
    if (reg.claimed.has(guid)) return;
    reg.claimed.set(guid, Infinity);
    try {
      const at = e.afterGuid ?? e.parentGuid;
      if (!at) return;
      for (const c of reg.copies.values()) {
        if (!c.isHidden || !live(reg, c, copy)) continue;
        try {
          if (c.isHidden(ev.collectionGuid ?? null)) return;
        } catch {
        }
      }
      const line = await copy.data.getLineItem(at);
      await reg.handler?.act(
        ev,
        /** @type {PluginLineItem} */
        line,
        copy
      );
    } finally {
      reg.claimed.set(guid, performance.now());
    }
  }
  __name(handle, "handle");
  function closeList(reg) {
    const list = reg.list;
    reg.list = null;
    try {
      list?.dropdown.destroy();
    } catch {
    }
  }
  __name(closeList, "closeList");
  function pick(list, cmd, snap) {
    const reg = registry();
    if (reg.list !== list) return Promise.resolve();
    closeList(reg);
    return Promise.resolve().then(async () => {
      const copy = cmd.copy;
      const fresh = copy && await copy.data.getLineItem(snap.guid);
      if (!copy || !fresh || fresh.record?.guid !== snap.recordGuid) return;
      if (reg.commands.get(cmd.name)?.copy !== copy || !live(reg, copy, list.copy)) return;
      await copy.write(snap.guid, `!${cmd.name}`, snap.segments);
    }).catch(() => {
    });
  }
  __name(pick, "pick");
  function openList(reg, line, copy) {
    const commands = [...reg.commands.values()].filter((c) => live(reg, c.copy, copy));
    const owner = live(reg, copy, copy) ? copy : reg.copies.get(copy.plugin);
    if (!commands.length || !owner || !live(reg, owner, copy)) return;
    const attachedTo = owner.ui.getActivePanel()?.getElement();
    if (!attachedTo) return;
    closeList(reg);
    const snap = { guid: line.guid, recordGuid: line.record?.guid, segments: JSON.parse(JSON.stringify(line.segments)) };
    const list = { dropdown: (
      /** @type {any} */
      null
    ), copy: owner };
    list.dropdown = owner.ui.createDropdown({
      attachedTo,
      options: commands.map((c) => ({ label: `!${c.name}: ${c.description}`, onSelected: /* @__PURE__ */ __name(() => pick(list, c, snap), "onSelected") }))
    });
    reg.list = list;
  }
  __name(openList, "openList");
  async function act(ev, line, copy) {
    const reg = registry();
    if (!line) return;
    if (ev.recordGuid && line.record?.guid !== ev.recordGuid) return;
    const cmd = parse(line.segments);
    if (!cmd) return;
    if (!cmd.name) {
      openList(reg, line, copy);
      return;
    }
    const c = reg.commands.get(cmd.name);
    if (c && live(reg, c.copy, copy)) await c.run(cmd.args, line);
  }
  __name(act, "act");
  function claims(segments, copy) {
    const reg = registry();
    const cmd = parse(segments);
    return Boolean(cmd?.name && live(reg, reg.commands.get(cmd.name)?.copy, copy));
  }
  __name(claims, "claims");
  function register(copy, cmd) {
    const reg = registry();
    if (!live(reg, copy, copy)) return false;
    const { name, description, run } = cmd ?? {};
    if (typeof name !== "string" || !NAME.test(name) || typeof run !== "function") return false;
    const held = reg.commands.get(name)?.copy;
    if (held && held.plugin !== copy.plugin && live(reg, held, copy)) return false;
    reg.commands.set(name, { name, description, run, copy });
    return true;
  }
  __name(register, "register");
  function leave(copy) {
    const reg = registry();
    for (const [name, c] of reg.commands) if (c.copy === copy) reg.commands.delete(name);
    if (reg.list?.copy === copy) closeList(reg);
  }
  __name(leave, "leave");
  function createLineCommands({ events, ui, data, plugin, workspace, write, isHidden }) {
    const HANDLER = { version: VERSION, handle, act, claims, register, leave };
    const me = { plugin, workspace, data, ui, write, isHidden, handler: HANDLER, gone: false, off };
    let id = events.on("lineitem.created", async (ev) => {
      try {
        await reg.handler?.handle(ev, me);
      } catch {
      }
    }, { collection: "*" });
    const g = (
      /** @type {any} */
      globalThis
    );
    const reg = g[/* @__PURE__ */ Symbol.for("thymer.lineCommands")] ??= {};
    reg.commands ??= /* @__PURE__ */ new Map();
    reg.copies ??= /* @__PURE__ */ new Map();
    reg.claimed ??= /* @__PURE__ */ new Map();
    reg.handler ??= null;
    reg.list ??= null;
    function elect() {
      let best = null;
      for (const c of reg.copies.values())
        if (c.workspace === workspace && (!best || c.handler.version >= best.version)) best = c.handler;
      reg.handler = best;
    }
    __name(elect, "elect");
    function off() {
      me.gone = true;
      if (id !== null) try {
        events.off(id);
        id = null;
      } catch {
      }
      try {
        reg.handler?.leave(me);
      } catch {
      }
      if (reg.copies.get(plugin) === me) reg.copies.delete(plugin);
      elect();
    }
    __name(off, "off");
    const prev = reg.copies.get(plugin);
    if (prev) try {
      prev.off();
    } catch {
    }
    reg.copies.delete(plugin);
    reg.copies.set(plugin, me);
    elect();
    return {
      register(cmd) {
        try {
          return !me.gone && reg.handler?.register(me, cmd) === true;
        } catch {
          return false;
        }
      },
      claimsLine(segments) {
        try {
          return !me.gone && reg.handler?.claims(segments, me) === true;
        } catch {
          return false;
        }
      },
      off
    };
  }
  __name(createLineCommands, "createLineCommands");

  // src/refresh.js
  var ROUND_MS = 6e5;
  var OVERLAP_MS = 12e4;
  var TARGET_CAP = 500;
  var LINK_CHUNK = 500;
  var IMPORT_CHUNK = 256;
  var RENEW_MS = 6e4;
  var FAIL_STREAK = 3;
  var ORPHAN_TRASH_MAX = 10;
  var advances = /* @__PURE__ */ __name((next, prev) => next != null && (prev == null || next > prev), "advances");
  function maxUpdated(issues) {
    let max = null;
    for (const issue of issues) {
      const p = parseJiraTime(issue?.fields?.updated);
      if (Number.isFinite(p) && (max == null || p > max)) max = p;
    }
    return max;
  }
  __name(maxUpdated, "maxUpdated");
  function gatesOpen(o) {
    return closedGate(o) === null;
  }
  __name(gatesOpen, "gatesOpen");
  function closedGate(o) {
    if (!o.hasToken) return "no-token";
    if (o.siteMismatch) return "site-mismatch";
    if (o.authHalt) return "auth-halt";
    if (o.now < (o.localCooldownUntil ?? 0)) return "cooldown";
    return null;
  }
  __name(closedGate, "closedGate");
  function pasteFailureAction(err) {
    if (err instanceof JiraError) {
      if (err.kind === "auth") return "auth";
      if (err.kind === "missing" || err.kind === "bad-request") return "skip";
    }
    return "stop";
  }
  __name(pasteFailureAction, "pasteFailureAction");
  function coolDown(session, until) {
    session.localCooldownUntil = Math.max(session.localCooldownUntil ?? 0, until);
  }
  __name(coolDown, "coolDown");
  var ISSUE_CACHE_MAX = 500;
  function cacheIssue(session, key, issue) {
    session.issueCache.delete(key);
    if (session.issueCache.size >= ISSUE_CACHE_MAX) {
      const oldest = session.issueCache.keys().next();
      if (!oldest.done) session.issueCache.delete(oldest.value);
    }
    session.issueCache.set(key, issue);
    session.lastIssue = issue;
  }
  __name(cacheIssue, "cacheIssue");
  function blockedBy(o) {
    return closedGate(o) ?? (o.running ? "running" : o.round != null && o.now - o.round < ROUND_MS ? "recent" : null);
  }
  __name(blockedBy, "blockedBy");
  var asError = /* @__PURE__ */ __name((e) => e instanceof Error ? e : new Error(String(e)), "asError");
  var isolated = /* @__PURE__ */ __name((e) => e instanceof JiraError && (e.kind === "bad-request" || e.kind === "forbidden" || e.kind === "missing"), "isolated");
  function knownComments(session, issue) {
    const held = session.issueCache.get(issue.key)?.fields;
    return held && held.updated === issue.fields.updated && held.comment?.total === issue.fields.comment.total ? held.comment : void 0;
  }
  __name(knownComments, "knownComments");
  var Stop = class extends Error {
    static {
      __name(this, "Stop");
    }
    /** @param {any} result */
    constructor(result) {
      super("refresh: round ended");
      this.result = result;
    }
  };
  async function openRound({ jira, store, config, session, now }) {
    const t0 = now();
    const site = normalizeSite(config.site);
    const errors = [];
    const count = { fetched: 0, written: 0 };
    const fetched = /* @__PURE__ */ new Map();
    const targets = (config.targets ?? []).filter((t) => t && typeof t.jql === "string" && t.jql.trim() && typeof t.note === "string" && t.note.trim()).map((t) => ({ ...t, level: resolveLevel(t, config) }));
    const prevRound = await store.state.getRound();
    if (!await store.state.setRound(t0)) throw new Error("the round lock could not be written to the hidden Jira data collection; nothing was sent");
    let stamp = t0;
    let ownsLock = true;
    const ownsRound = /* @__PURE__ */ __name(async () => await store.state.getRound() === stamp, "ownsRound");
    const setOwnRound = /* @__PURE__ */ __name(async (ms) => {
      if (await ownsRound()) await store.state.setRound(ms);
    }, "setOwnRound");
    const regions = { keys: (
      /** @type {Set<string>} */
      /* @__PURE__ */ new Set()
    ), ok: true };
    const outcome = /* @__PURE__ */ __name(() => ({ ...count, ...errors.length ? { errors } : {} }), "outcome");
    const renderFor = /* @__PURE__ */ __name((level, issue, redo) => {
      const list = levelFields(config.fields, level);
      const holds = /* @__PURE__ */ __name((id) => list.some((f) => f.id === id), "holds");
      const rendered = { fieldsMd: fieldsMd(list, issue) };
      if (holds("description") && redo.description) rendered.descriptionMd = toMarkdown(issue?.fields?.description);
      if (holds("comment") && redo.comments) rendered.commentsMd = formatComments(issue?.fields?.comment?.comments, session.timeZone ?? "UTC", issue?.fields?.comment?.total);
      return rendered;
    }, "renderFor");
    const failGlobal = /* @__PURE__ */ __name(async (e) => {
      errors.push(e);
      const kind = e instanceof JiraError ? e.kind : "network";
      if (kind === "auth") {
        await setOwnRound(prevRound ?? t0 - ROUND_MS);
        throw new Stop({ ...outcome(), halted: "auth" });
      }
      if (kind === "cancelled") {
        await setOwnRound(prevRound ?? t0 - ROUND_MS);
        throw new Stop(outcome());
      }
      if (kind === "rate" || kind === "server") {
        const wait = cooldownMs(e);
        const failedAt = now();
        await setOwnRound(failedAt - ROUND_MS + wait);
        coolDown(session, failedAt + wait);
        throw new Stop(outcome());
      }
      await setOwnRound(prevRound ?? t0 - ROUND_MS);
      coolDown(session, now() + COOLDOWN_FLOOR_MS);
      throw new Stop(outcome());
    }, "failGlobal");
    const stopIfCancelled = /* @__PURE__ */ __name(async () => {
      if (jira.cancelled()) await failGlobal(new JiraError("cancelled", "cancelled"));
      if (ownsLock && now() - stamp >= RENEW_MS) {
        ownsLock = await store.state.getRound() === stamp;
        if (ownsLock) {
          stamp = now();
          ownsLock = await store.state.setRound(stamp);
        }
        if (!ownsLock) {
          errors.push(new Error("another device took the refresh round; this round stopped"));
          throw new Stop(outcome());
        }
      }
    }, "stopIfCancelled");
    let tz = session.timeZone ?? null;
    const timeZone = /* @__PURE__ */ __name(async () => {
      if (tz) return tz;
      try {
        const me = await jira.me();
        tz = typeof me?.timeZone === "string" && me.timeZone ? me.timeZone : "UTC";
      } catch (e) {
        await failGlobal(e);
      }
      session.timeZone = tz;
      return (
        /** @type {string} */
        tz
      );
    }, "timeZone");
    const release = /* @__PURE__ */ __name(() => setOwnRound(prevRound ?? t0 - ROUND_MS), "release");
    return { jira, store, config, session, now, t0, site, targets, errors, count, fetched, regions, outcome, renderFor, failGlobal, stopIfCancelled, ownsRound, timeZone, release };
  }
  __name(openRound, "openRound");
  function keep({ count, session, fetched }, issue) {
    count.fetched++;
    cacheIssue(session, issue.key, issue);
    fetched.set(issue.key, issue);
  }
  __name(keep, "keep");
  async function askAlone(round, key) {
    const { jira, config, failGlobal } = round;
    try {
      for await (const issue of jira.search(`key = ${key}`, fieldsFor("minimal", config.template, config.fields))) {
        keep(round, issue);
        return issue;
      }
    } catch (e) {
      if (!isolated(e)) await failGlobal(e);
    }
    return null;
  }
  __name(askAlone, "askAlone");
  async function loadWatermarks({ store, config, session, site, targets }) {
    const linkFp = JSON.stringify({ template: config.template, site });
    const wmL0 = await store.state.getWatermark("links");
    const linksStale = Boolean(wmL0 && wmL0.fp !== linkFp);
    if (linksStale) {
      await store.state.setWatermark("links", null, null);
      session.issueCache.clear();
    }
    const fpOf = /* @__PURE__ */ __name((t) => JSON.stringify({ jql: t.jql, level: t.level, note: t.note, template: config.template, site }), "fpOf");
    const targetWm = /* @__PURE__ */ new Map();
    for (const t of targets) {
      const wm = await store.state.getWatermark(t.id);
      if (wm && wm.fp !== fpOf(t)) await store.state.setWatermark(t.id, null, null);
      if (wm && wm.fp === fpOf(t)) targetWm.set(t.id, wm);
    }
    return { linkFp, wmL0, linksStale, fpOf, targetWm };
  }
  __name(loadWatermarks, "loadWatermarks");
  async function readRows({ store, errors }) {
    try {
      return await store.tickets.rows();
    } catch (e) {
      errors.push(asError(e));
      return null;
    }
  }
  __name(readRows, "readRows");
  var isMarked = /* @__PURE__ */ __name((e) => String(e.title).endsWith(NOT_FOUND), "isMarked");
  async function fetchMembership(round) {
    const { jira, store, targets, errors, failGlobal, timeZone } = round;
    const runs = [];
    for (const t of targets) {
      const epoch = formatJqlTime(0, await timeZone());
      const run = { t, keys: [], truncated: false, memberFailed: false, issues: [], collected: /* @__PURE__ */ new Set(), stalled: false, failed: false, failedAt: null };
      runs.push(run);
      try {
        for await (const issue of jira.search(withUpdatedFilter(t.jql, epoch), ["key"])) {
          if (run.keys.length >= TARGET_CAP) {
            run.truncated = true;
            break;
          }
          run.keys.push(issue.key);
        }
      } catch (e) {
        if (!isolated(e)) await failGlobal(e);
        errors.push(e);
        run.memberFailed = true;
        continue;
      }
      if (run.truncated) errors.push(new Error(`target "${t.id}": more than ${TARGET_CAP} issues match; result lines of tickets that left the query are not removed`));
    }
    const levelOf = /* @__PURE__ */ new Map();
    for (const run of runs) for (const key of run.keys) levelOf.set(key, highestLevel([levelOf.get(key), run.t.level]));
    const entries = store.lines.index();
    const live2 = new Set(entries.filter((e) => !isMarked(e)).map((e) => e.key));
    const dead = new Set(entries.filter(isMarked).map((e) => e.key));
    for (const [key, pinned] of store.lines.pins()) {
      if (dead.has(key) && !live2.has(key)) continue;
      levelOf.set(key, highestLevel([levelOf.get(key), ...pinned]));
    }
    const stamps = /* @__PURE__ */ new Map();
    if (runs.some((r) => r.memberFailed)) {
      const rows = await readRows(round);
      if (!rows) for (const r of runs) r.memberFailed = true;
      else for (const r of rows) if (r.level) stamps.set(r.key, r.level);
      for (const [key, level] of levelOf) levelOf.set(key, highestLevel([level, stamps.get(key)]));
    }
    return { runs, levelOf, floorOf: /* @__PURE__ */ __name((key) => stamps.get(key) ?? "minimal", "floorOf"), handled: /* @__PURE__ */ new Set(
      /** @type {string[]} */
      []
    ), failedKeys: /* @__PURE__ */ new Set(
      /** @type {string[]} */
      []
    ) };
  }
  __name(fetchMembership, "fetchMembership");
  async function upsertAt(round, level, issues) {
    const { store, config, errors, count, renderFor, stopIfCancelled } = round;
    const failed = /* @__PURE__ */ new Set();
    let failedAt = null;
    const fail = /* @__PURE__ */ __name((issue) => {
      failed.add(issue.key);
      const at = parseJiraTime(issue?.fields?.updated);
      failedAt = Math.min(failedAt ?? Infinity, Number.isFinite(at) ? at : -Infinity);
    }, "fail");
    if (!issues.length) return { failed, failedAt, stuck: false };
    const rows = await readRows(round);
    if (!rows) {
      for (const issue of issues) fail(issue);
      return { failed, failedAt, stuck: false };
    }
    const entries = plan(issues, rows, level, config.fields);
    let inARow = 0;
    for (let i = 0; i < entries.length; i++) {
      const p = entries[i];
      if (p.action === "skip") continue;
      await stopIfCancelled();
      try {
        await store.tickets.upsert(p.issue, p.owned, renderFor(level, p.issue, p.redo));
        count.written++;
        inARow = 0;
      } catch (e) {
        errors.push(asError(e));
        fail(p.issue);
        if (++inARow >= FAIL_STREAK) {
          for (const rest of entries.slice(i + 1)) if (rest.action !== "skip") fail(rest.issue);
          return { failed, failedAt, stuck: true };
        }
      }
    }
    return { failed, failedAt, stuck: false };
  }
  __name(upsertAt, "upsertAt");
  async function upsertKeys(round, keys, level) {
    const { jira, config, session, errors, failGlobal } = round;
    const got = /* @__PURE__ */ new Map();
    const failed = /* @__PURE__ */ new Set();
    for (let i = 0; i < keys.length; i += IMPORT_CHUNK) {
      const issues = [];
      try {
        for await (const issue of jira.search(`key in (${keys.slice(i, i + IMPORT_CHUNK).join(", ")})`, fieldsFor(level, config.template, config.fields), { known: /* @__PURE__ */ __name((x) => knownComments(session, x), "known") })) {
          keep(round, issue);
          got.set(issue.key, issue);
          issues.push(issue);
        }
      } catch (e) {
        if (!isolated(e)) await failGlobal(e);
        errors.push(e);
        continue;
      }
      const res = await upsertAt(round, level, issues);
      for (const k of res.failed) failed.add(k);
      if (res.stuck) {
        for (const k of keys.slice(i + IMPORT_CHUNK)) failed.add(k);
        break;
      }
    }
    return { fetched: got, failed };
  }
  __name(upsertKeys, "upsertKeys");
  async function upsertNow(deps, keys, level) {
    const round = await openRound(deps);
    try {
      return await upsertKeys(round, keys, level);
    } catch (u) {
      if (u instanceof Stop) return u.result;
      throw u;
    } finally {
      await round.release();
    }
  }
  __name(upsertNow, "upsertNow");
  async function syncTargets(round, marks, members) {
    const { jira, config, session, errors, failGlobal, timeZone } = round;
    const { levelOf, floorOf, handled, failedKeys } = members;
    for (const run of members.runs) {
      if (run.memberFailed) continue;
      const { t } = run;
      const wm = marks.targetWm.get(t.id) ?? null;
      const since = formatJqlTime(wm && wm.wm != null ? wm.wm - OVERLAP_MS : 0, await timeZone());
      let truncated = false;
      try {
        for await (const issue of jira.search(withUpdatedFilter(t.jql, since, "ORDER BY updated ASC"), fieldsFor(t.level, config.template, config.fields), { max: TARGET_CAP, known: /* @__PURE__ */ __name((i) => knownComments(session, i), "known") })) {
          if (run.issues.length >= TARGET_CAP) {
            truncated = true;
            break;
          }
          run.issues.push(issue);
          keep(round, issue);
        }
      } catch (e) {
        if (!isolated(e)) await failGlobal(e);
        errors.push(e);
        run.failed = true;
        continue;
      }
      const batchMax = truncated ? maxUpdated(run.issues) : null;
      run.stalled = truncated && (batchMax == null || wm?.wm != null && batchMax <= wm.wm);
      if (run.stalled) errors.push(new Error(`target "${t.id}": more than ${TARGET_CAP} issues share one ${OVERLAP_MS / 6e4}-minute update window; narrow the JQL`));
      else if (truncated) errors.push(new Error(`target "${t.id}": more than ${TARGET_CAP} issues match; the oldest ${TARGET_CAP} were synced, the rest follow in later rounds`));
      const own = [];
      for (const issue of run.issues) {
        const level = highestLevel([levelOf.get(issue.key), floorOf(issue.key), t.level]);
        levelOf.set(issue.key, level);
        if (level === t.level) own.push(issue);
        else run.collected.add(issue.key);
      }
      for (const issue of own) handled.add(issue.key);
      const res = await upsertAt(round, t.level, own);
      run.failedAt = res.failedAt;
      for (const k of res.failed) failedKeys.add(k);
      if (!run.collected.size) await saveTargetWatermark(round, marks, run);
    }
  }
  __name(syncTargets, "syncTargets");
  async function upsertMissing(round, marks, members) {
    const { levelOf, handled, failedKeys, runs } = members;
    const { config } = round;
    const collected = new Set(runs.flatMap((r) => [...r.collected]));
    const rows = levelOf.size ? await readRows(round) : [];
    const need = new Map(LEVELS.map((l) => [l, []]));
    if (rows) {
      const have = new Map(rows.map((r) => [r.key, r]));
      for (const [key, level] of levelOf) {
        if (handled.has(key) || failedKeys.has(key)) continue;
        const row = have.get(key);
        if (stale(row, level, config.fields) || collected.has(key)) need.get(level).push(key);
      }
    }
    for (const [level, keys] of need) {
      if (!keys.length) continue;
      const res = await upsertKeys(round, keys, level);
      for (const k of res.failed) failedKeys.add(k);
      for (const k of res.fetched.keys()) handled.add(k);
      for (const k of keys) if (!res.fetched.has(k)) failedKeys.add(k);
    }
    for (const run of runs) {
      if (!run.collected.size) continue;
      for (const issue of run.issues) {
        if (!run.collected.has(issue.key) || !(failedKeys.has(issue.key) || !rows)) continue;
        const at = parseJiraTime(issue?.fields?.updated);
        run.failedAt = Math.min(run.failedAt ?? Infinity, Number.isFinite(at) ? at : -Infinity);
      }
      await saveTargetWatermark(round, marks, run);
    }
  }
  __name(upsertMissing, "upsertMissing");
  async function writeResults(round, members) {
    const { store, config, session, site, errors, count, fetched, regions, stopIfCancelled } = round;
    const titleOf = /* @__PURE__ */ __name((key) => {
      const issue = fetched.get(key) ?? session.issueCache.get(key);
      return issue?.fields ? linkTitle(issue, config.template) : void 0;
    }, "titleOf");
    for (const run of members.runs) {
      if (run.memberFailed) {
        regions.ok = false;
        continue;
      }
      const { t } = run;
      await stopIfCancelled();
      try {
        let keys = run.keys;
        const held = run.truncated || keys.some((k) => titleOf(k) === void 0) ? await store.results.read(t.note) : null;
        if (held?.gone) {
          errors.push(new Error(`target "${t.id}": its note no longer exists`));
          continue;
        }
        if (run.truncated && held) {
          const named = new Set(keys);
          keys = [...keys, ...held.keys.filter((k) => !named.has(k))];
        }
        const shown = new Set(held?.keys ?? []);
        const bare = held ? keys.filter((k) => titleOf(k) === void 0 && !shown.has(k) && !members.failedKeys.has(k)) : [];
        for (const level of LEVELS) {
          const ks = bare.filter((k) => (members.levelOf.get(k) ?? members.floorOf(k)) === level);
          if (ks.length) await upsertKeys(round, ks, level);
        }
        const entries = keys.map((key) => ({ key, url: browseUrl(site, key), title: titleOf(key), recordGuid: showsCard(t.level) ? store.tickets.guidOf(key) ?? void 0 : null }));
        const wrote = await store.results.write(t.note, entries);
        if (wrote.gone) errors.push(new Error(`target "${t.id}": its note no longer exists`));
        else {
          count.written += wrote.changed ?? 0;
          for (const k of wrote.keys) regions.keys.add(k);
        }
      } catch (e) {
        if (e instanceof Stop) throw e;
        errors.push(asError(e));
        regions.ok = false;
      }
    }
  }
  __name(writeResults, "writeResults");
  async function fetchLinks(round, reconcile) {
    const { jira, store, config, errors, count, failGlobal, stopIfCancelled, timeZone, fetched } = round;
    const allEntries = store.lines.index();
    const active = allEntries.filter((e) => !isMarked(e));
    const rows = await readRows(round);
    const rowOf = new Map((rows ?? []).map((r) => [r.key, r]));
    const pins = store.lines.pins();
    const levelFor = /* @__PURE__ */ __name((key) => highestLevel([rowOf.get(key)?.level, ...pins.get(key) ?? []]), "levelFor");
    const isStale = /* @__PURE__ */ __name((key) => rowOf.has(key) && stale(rowOf.get(key), levelFor(key), config.fields), "isStale");
    const linkKeys = new Set(active.map((e) => e.key));
    const wantedLinks = [...linkKeys].filter((k) => !fetched.has(k));
    const wantedStored = [...rowOf.keys()].filter((k) => !fetched.has(k) && !linkKeys.has(k));
    const watch = [...linkKeys, ...rowOf.keys()];
    let linkAborted = !rows;
    const linkIssues = /* @__PURE__ */ new Map();
    const storedIssues = /* @__PURE__ */ new Map();
    if (wantedLinks.length || wantedStored.length) {
      const wmL = await store.state.getWatermark("links");
      const filter = wmL && wmL.wm != null ? formatJqlTime(wmL.wm - OVERLAP_MS, await timeZone()) : null;
      const linksSince = reconcile ? null : filter;
      const markMissing = /* @__PURE__ */ __name(async (key) => {
        for (const entry of active.filter((x) => x.key === key)) {
          if (isMarked(entry)) continue;
          await stopIfCancelled();
          try {
            const r = await store.lines.rewrite(entry.line, entry.key, entry.title, `${entry.title}${NOT_FOUND}`);
            if (r === "written") count.written++;
          } catch (e) {
            errors.push(asError(e));
          }
        }
      }, "markMissing");
      const runKeys = /* @__PURE__ */ __name(async (keys, level, since, ask) => {
        if (linkAborted) return;
        const got = /* @__PURE__ */ new Set();
        try {
          for await (const issue of jira.search(withUpdatedFilter(`key in (${keys.join(", ")})`, since), fieldsFor(level, config.template, config.fields))) {
            got.add(issue.key);
            linkIssues.set(issue.key, issue);
            keep(round, issue);
            if (rowOf.has(issue.key)) storedIssues.set(level, [...storedIssues.get(level) ?? [], issue]);
          }
        } catch (e) {
          const kind = e instanceof JiraError ? e.kind : "network";
          if (kind !== "bad-request") {
            await failGlobal(e);
            return;
          }
          if (keys.length === 1) {
            try {
              for await (const _ of jira.search(`key = ${keys[0]}`, ["key"])) void _;
              errors.push(e);
              linkAborted = true;
            } catch (leafErr) {
              if (!isolated(leafErr)) {
                await failGlobal(leafErr);
                return;
              }
              await markMissing(keys[0]);
            }
            return;
          }
          const half = Math.ceil(keys.length / 2);
          await runKeys(keys.slice(0, half), level, since, ask);
          await runKeys(keys.slice(half), level, since, ask);
          return;
        }
        if (since != null || !ask) return;
        for (const key of keys) {
          if (got.has(key)) continue;
          const issue = await askAlone(round, key);
          if (issue) linkIssues.set(key, issue);
          else await markMissing(key);
        }
      }, "runKeys");
      const runLevels = /* @__PURE__ */ __name(async (keys, since, ask) => {
        for (const level of LEVELS) {
          for (const old of [false, true]) {
            const ofLevel = keys.filter((k) => levelFor(k) === level && isStale(k) === old);
            for (let i = 0; i < ofLevel.length; i += LINK_CHUNK) {
              await runKeys(ofLevel.slice(i, i + LINK_CHUNK), level, old ? null : since, ask);
              if (linkAborted) return;
            }
          }
        }
      }, "runLevels");
      await runLevels(wantedLinks, linksSince, true);
      if (!linkAborted) await runLevels(wantedStored, filter, false);
      for (const [level, issues] of storedIssues) {
        if ((await upsertAt(round, level, issues)).failed.size) linkAborted = true;
      }
    }
    const merged = new Map(fetched);
    for (const [k, v] of linkIssues) merged.set(k, v);
    return { allEntries, active, merged, linkAborted, watch };
  }
  __name(fetchLinks, "fetchLinks");
  async function rewriteLinks({ store, config, errors, count, stopIfCancelled }, allEntries, merged) {
    let linkWritesUnconfirmed = false;
    for (const entry of allEntries) {
      const issue = merged.get(entry.key);
      if (!issue) continue;
      await stopIfCancelled();
      try {
        const r = await store.lines.rewrite(entry.line, entry.key, entry.title, linkTitle(issue, config.template));
        if (r === "written") count.written++;
        if (r === "deferred") linkWritesUnconfirmed = true;
      } catch (e) {
        errors.push(asError(e));
        linkWritesUnconfirmed = true;
      }
    }
    return linkWritesUnconfirmed;
  }
  __name(rewriteLinks, "rewriteLinks");
  async function saveTargetWatermark({ store, stopIfCancelled }, { fpOf, targetWm }, run) {
    if (run.stalled || run.failed || !run.issues.length) return;
    await stopIfCancelled();
    const wm = targetWm.get(run.t.id) ?? null;
    const newest = maxUpdated(run.issues);
    const maxUp = run.failedAt == null || newest == null ? newest : Math.min(newest, run.failedAt - 1);
    if (maxUp != null && Number.isFinite(maxUp) && advances(maxUp, wm?.wm)) await store.state.setWatermark(run.t.id, maxUp, fpOf(run.t));
  }
  __name(saveTargetWatermark, "saveTargetWatermark");
  async function saveLinkWatermark({ store, stopIfCancelled }, { linkFp, wmL0, linksStale }, { watch, merged, linkAborted }, linkWritesUnconfirmed) {
    let maxLink = null;
    for (const key of watch) {
      const issue = merged.get(key);
      const p = issue ? parseJiraTime(issue.fields?.updated) : NaN;
      if (Number.isFinite(p) && (maxLink == null || p > maxLink)) maxLink = p;
    }
    await stopIfCancelled();
    const wmLinks = linksStale ? null : wmL0?.wm ?? null;
    if (advances(maxLink, wmLinks) && !linkAborted && !linkWritesUnconfirmed) await store.state.setWatermark("links", maxLink, linkFp);
  }
  __name(saveLinkWatermark, "saveLinkWatermark");
  async function reconcileDaily(round, reconcile, { allEntries, active, linkAborted }, members) {
    const { store, t0, stopIfCancelled } = round;
    await stopIfCancelled();
    const reconciled = await store.state.getReconciled();
    if (reconciled == null) {
      await store.state.setReconciled(t0);
    } else if (reconcile) {
      await recheckMarked(round, allEntries, active);
      await stopIfCancelled();
      await store.state.setReconciled(t0);
      if (!linkAborted) await trashOrphans(round, members);
    }
  }
  __name(reconcileDaily, "reconcileDaily");
  async function trashOrphans({ store, errors, regions, stopIfCancelled, ownsRound }, members) {
    if (!regions.ok) return;
    await stopIfCancelled();
    if (!await ownsRound()) return;
    try {
      await store.tickets.trashOrphans({
        regionKeys: regions.keys,
        skip: members.handled,
        max: ORPHAN_TRASH_MAX,
        ownsRound: /* @__PURE__ */ __name(async () => {
          await stopIfCancelled();
          return ownsRound();
        }, "ownsRound")
      });
    } catch (e) {
      if (e instanceof Stop) throw e;
      errors.push(asError(e));
    }
  }
  __name(trashOrphans, "trashOrphans");
  async function recheckMarked(round, allEntries, active) {
    const { jira, store, config, errors, count, failGlobal, stopIfCancelled } = round;
    const fresh = new Set(active);
    const missing = allEntries.filter((e) => !fresh.has(e) && isMarked(e));
    if (missing.length) {
      const back = /* @__PURE__ */ new Map();
      const requery = /* @__PURE__ */ __name(async (keys2) => {
        const got = /* @__PURE__ */ new Set();
        try {
          for await (const issue of jira.search(`key in (${keys2.join(", ")})`, fieldsFor("minimal", config.template, config.fields))) {
            got.add(issue.key);
            back.set(issue.key, issue);
          }
        } catch (e) {
          const kind = e instanceof JiraError ? e.kind : "network";
          if (kind !== "bad-request") {
            await failGlobal(e);
            return;
          }
          if (keys2.length === 1) {
            const issue = await askAlone(round, keys2[0]);
            if (issue) back.set(keys2[0], issue);
            return;
          }
          const half = Math.ceil(keys2.length / 2);
          await requery(keys2.slice(0, half));
          await requery(keys2.slice(half));
          return;
        }
        if ([...got].every((k) => keys2.includes(k))) return;
        for (const key of keys2) {
          if (got.has(key)) continue;
          const issue = await askAlone(round, key);
          if (issue) back.set(key, issue);
        }
      }, "requery");
      const keys = [...new Set(missing.map((e) => e.key))];
      for (let i = 0; i < keys.length; i += LINK_CHUNK) await requery(keys.slice(i, i + LINK_CHUNK));
      for (const entry of missing) {
        const issue = back.get(entry.key);
        if (!issue) continue;
        await stopIfCancelled();
        try {
          const r = await store.lines.rewrite(entry.line, entry.key, entry.title, linkTitle(issue, config.template));
          if (r === "written") count.written++;
        } catch (e) {
          errors.push(asError(e));
        }
      }
    }
  }
  __name(recheckMarked, "recheckMarked");
  async function refresh({ reconcile = false, ...deps }) {
    const round = await openRound(deps);
    try {
      const marks = await loadWatermarks(round);
      const members = await fetchMembership(round);
      await syncTargets(round, marks, members);
      await upsertMissing(round, marks, members);
      await writeResults(round, members);
      const links = await fetchLinks(round, reconcile);
      const unconfirmed = await rewriteLinks(round, links.allEntries, links.merged);
      await saveLinkWatermark(round, marks, links, unconfirmed);
      await reconcileDaily(round, reconcile, links, members);
      await round.stopIfCancelled();
      return round.outcome();
    } catch (u) {
      if (u instanceof Stop) return (
        /** @type {any} */
        u.result
      );
      throw u;
    }
  }
  __name(refresh, "refresh");

  // src/paste.js
  function siteMismatchOf(auth, cfgSite) {
    return Boolean(auth?.token && cfgSite && auth.site !== normalizeSite(cfgSite));
  }
  __name(siteMismatchOf, "siteMismatchOf");
  var PASTE_RESTARTS_MAX = 3;
  var NOT_FOUND_TTL_MS = 6e5;
  async function runPaste(deps, lineGuid, restarts = 0) {
    const store = deps.store();
    if (!store) return;
    let segs = await store.lines.readSegments(lineGuid);
    if (!segs) return;
    if (store.lines.isSelfWrite(lineGuid, segs)) return;
    if (deps.claimsLine?.(segs)) return;
    const auth = deps.auth();
    if (!gatesOpen({ now: Date.now(), hasToken: Boolean(auth?.token), siteMismatch: deps.siteMismatch(), authHalt: deps.session.authHalt, localCooldownUntil: deps.session.localCooldownUntil })) return;
    if (!auth) return;
    const site = normalizeSite(deps.cfg().site);
    if (!site) return;
    const wanted = /* @__PURE__ */ new Map();
    for (const seg of segs) {
      if (seg.type === "linkobj") continue;
      for (const k of keysOf(seg, site)) wanted.set(k.key, (wanted.get(k.key) ?? true) && seg.type === "text");
    }
    for (const [k, bare] of wanted) if (bare && deps.session.notFound.has(k)) wanted.delete(k);
    if (!wanted.size) return;
    if (!await store.lines.eligibleForPaste(lineGuid)) return;
    const { issues, halt } = await fetchIssues(deps, auth, wanted);
    if (halt) return;
    const restart = /* @__PURE__ */ __name(() => {
      if (restarts < PASTE_RESTARTS_MAX) deps.schedule(lineGuid, restarts + 1);
    }, "restart");
    const fresh = await store.lines.readSegments(lineGuid);
    if (!fresh || JSON.stringify(fresh) !== JSON.stringify(segs)) return restart();
    if (deps.claimsLine?.(fresh)) return;
    const { segments: out, converted } = linkify(fresh, site, deps.cfg().template, issues);
    if (!converted.size) return;
    if (identityChanged(deps.auth(), normalizeSite(auth.site), auth.token, auth.cloudId)) return;
    if (!await store.lines.replaceSegments(lineGuid, out, fresh)) return restart();
    let unindexed = 0;
    for (const [key, title] of converted) if (!await store.lines.add(lineGuid, key, title)) unindexed++;
    if (unindexed) deps.setStatus(`Jira: ${unindexed} link(s) written but not indexed; re-index the note`);
  }
  __name(runPaste, "runPaste");
  async function fetchIssues(deps, auth, keys) {
    const fields = fieldsFor("minimal", deps.cfg().template, deps.cfg().fields);
    const issues = /* @__PURE__ */ new Map();
    let client = null;
    const ask = /* @__PURE__ */ __name(async (ks) => {
      const single = ks.length === 1;
      let returned = false;
      try {
        client ??= await deps.connect(auth);
        for await (const issue of client.search(single ? `key = ${ks[0]}` : `key in (${ks.join(", ")})`, fields)) {
          if (single) {
            issues.set(ks[0], issue);
            cacheIssue(deps.session, ks[0], issue);
            break;
          }
          returned = true;
          if (!ks.includes(issue.key)) continue;
          issues.set(issue.key, issue);
          cacheIssue(deps.session, issue.key, issue);
        }
      } catch (e) {
        if (isCancelled(e)) return true;
        const action = pasteFailureAction(e);
        if (action === "auth") {
          if (deps.auth()?.token === auth.token) deps.session.authHalt = true;
          deps.setStatus(deps.describe(e));
          return true;
        }
        if (action === "skip") {
          if (!single) {
            const half = Math.ceil(ks.length / 2);
            return await ask(ks.slice(0, half)) || await ask(ks.slice(half));
          }
          if (keys.get(ks[0])) deps.session.notFound.set(ks[0], true);
          return false;
        }
        deps.setStatus(deps.describe(e));
        coolDown(deps.session, Date.now() + cooldownMs(
          /** @type {{ retryAfterMs?: number }} */
          e
        ));
        return true;
      }
      for (const key of ks) {
        if (issues.has(key)) continue;
        if (!single) {
          if (!returned) {
            if (keys.get(key)) deps.session.notFound.set(key, true);
            continue;
          }
          if (await ask([key])) return true;
        } else if (keys.get(key)) deps.session.notFound.set(key, true);
      }
      return false;
    }, "ask");
    const halt = keys.size > 0 && await ask([...keys.keys()]);
    return { issues, halt };
  }
  __name(fetchIssues, "fetchIssues");

  // src/store.js
  var DATA_MARKER = "jira_data";
  var TICKETS_MARKER = "jira_tickets";
  var LINK_META = "jira.link";
  var STATE_META = "jira.state";
  var MARKER_META = "jira.marker";
  var RESULT_META = "jira.rkey";
  var ROUND_META = "jira.round";
  var RECONCILED_META = "jira.reconciled";
  var wmKey = /* @__PURE__ */ __name((id) => `jira.wm.${id}`, "wmKey");
  var fpKey = /* @__PURE__ */ __name((id) => `jira.fp.${id}`, "fpKey");
  var SELF_WRITE_TTL_MS = 1e4;
  var EDIT_WINDOW_MS = 1500;
  var cmpStr = /* @__PURE__ */ __name((a, b) => a < b ? -1 : a > b ? 1 : 0, "cmpStr");
  var ekey = /* @__PURE__ */ __name((line, key) => `${line}|${key}`, "ekey");
  var asSegs = /* @__PURE__ */ __name((s) => (
    /** @type {PluginLineItemSegment[]} */
    /** @type {unknown} */
    s
  ), "asSegs");
  var linkedKeys = /* @__PURE__ */ __name((s) => {
    const link = s?.type === "linkobj" ? s.text?.link : null;
    try {
      const host = new URL(link).hostname;
      return keysOf(s, host).map((k) => ({ ...k, host }));
    } catch {
      return [];
    }
  }, "linkedKeys");
  function expiring(ttl, now = Date.now) {
    const m = /* @__PURE__ */ new Map();
    return {
      /** @param {string} k @param {any} v */
      set(k, v) {
        m.set(k, { v, at: now() });
        if (m.size > 1e3) {
          for (const [g, e] of m) if (now() - e.at >= ttl) m.delete(g);
        }
      },
      /** @param {string} k */
      get(k) {
        const e = m.get(k);
        if (e && now() - e.at < ttl) return e.v;
        m.delete(k);
        return void 0;
      },
      /** @param {string} k */
      has(k) {
        return this.get(k) !== void 0;
      },
      clear() {
        m.clear();
      },
      get size() {
        return m.size;
      }
    };
  }
  __name(expiring, "expiring");
  function rewriteAction(o) {
    if (o.recentlyEdited) return "deferred";
    if (!o.present && o.otherSite) return "skipped";
    if (o.present && o.shownTitle === o.newTitle && o.shownTitle !== o.oldTitle) return "indexed";
    if (!o.present || o.shownTitle !== o.oldTitle) return "detached";
    return o.shownTitle === o.newTitle ? "skipped" : "written";
  }
  __name(rewriteAction, "rewriteAction");
  function ancestorsOf(item, byGuid) {
    const out = [];
    const seen = /* @__PURE__ */ new Set([item.guid]);
    let cur = byGuid.get(item.parent_guid);
    while (cur && !seen.has(cur.guid)) {
      out.push(cur);
      seen.add(cur.guid);
      cur = byGuid.get(cur.parent_guid);
    }
    return out;
  }
  __name(ancestorsOf, "ancestorsOf");
  function pluginRegion(all, recordGuid) {
    const raw = new Map(all.map((i) => [i.guid, i]));
    const own = all.filter((i) => (!i.record?.guid || i.record.guid === recordGuid) && !ancestorsOf(i, raw).some((a) => a.type === "transclusion"));
    const byGuid = new Map(own.map((i) => [i.guid, i]));
    const topLevel = own.filter((i) => !byGuid.has(i.parent_guid ?? ""));
    const cut = topLevel.findIndex((i) => i.props?.[MARKER_META] != null);
    const roots = cut < 0 ? /* @__PURE__ */ new Set() : new Set(topLevel.slice(cut).map((i) => i.guid));
    const inRegion = /* @__PURE__ */ __name((i) => roots.has(i.guid) || ancestorsOf(i, byGuid).some((a) => roots.has(a.guid)), "inRegion");
    const embedsOf = /* @__PURE__ */ __name((lineGuid) => own.filter((i) => (i.parent_guid ?? "") === lineGuid && i.type === "transclusion"), "embedsOf");
    return { own, byGuid, topLevel, cut, marker: cut < 0 ? null : topLevel[cut], roots, inRegion, embedsOf };
  }
  __name(pluginRegion, "pluginRegion");
  function partOf(all, name) {
    const byGuid = new Map(all.map((i) => [i.guid, i]));
    const topLevel = all.filter((i) => !byGuid.has(i.parent_guid ?? ""));
    const start = topLevel.findIndex((i) => i.props?.[MARKER_META] === name);
    const next = start < 0 ? -1 : topLevel.findIndex((i, k) => k > start && i.props?.[MARKER_META] != null);
    const own = start < 0 ? [] : topLevel.slice(start, next < 0 ? void 0 : next);
    const roots = new Set(own.map((i) => i.guid));
    const inPart = /* @__PURE__ */ __name((i) => roots.has(i.guid) || ancestorsOf(i, byGuid).some((a) => roots.has(a.guid)), "inPart");
    return { byGuid, topLevel, marker: start < 0 ? null : topLevel[start], last: own.at(-1) ?? null, inPart };
  }
  __name(partOf, "partOf");
  var propName = /* @__PURE__ */ __name((conf, id, fallback) => (conf?.fields ?? []).find((f) => f.id === id)?.label || fallback, "propName");
  function isHiddenData(conf) {
    const custom = conf?.custom ?? {};
    return custom[DATA_MARKER] === true || custom[TICKETS_MARKER] === true;
  }
  __name(isHiddenData, "isHiddenData");
  var recordName = /* @__PURE__ */ __name((data, guid) => data.getRecord(guid)?.getName() ?? "", "recordName");
  async function openStore(data, events, deps) {
    const getSite = deps?.getSite ?? (() => "");
    const report = deps?.onError ?? (() => {
    });
    const sleep = deps?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const guarded = /* @__PURE__ */ __name((p) => {
      p.catch((e) => report(e));
    }, "guarded");
    let dataCol = null;
    let ticketsCol = null;
    let ticketsGuid = "";
    let ticketsReady = null;
    const ownRecords = /* @__PURE__ */ new Set();
    const hiddenGuids = /* @__PURE__ */ new Set();
    const plainGuids = /* @__PURE__ */ new Set();
    const ids = /* @__PURE__ */ new Map();
    const lostIds = /* @__PURE__ */ new Set();
    const trashedGuids = /* @__PURE__ */ new Set();
    async function hiddenCollection(marker, name, make = true) {
      const scan = /* @__PURE__ */ __name(() => data.getAllCollections().then((all) => all.filter((c) => c.getConfiguration()?.custom?.[marker] === true)), "scan");
      const scanSorted = /* @__PURE__ */ __name(async () => (await scan()).sort((a, b) => cmpStr(a.getGuid(), b.getGuid())), "scanSorted");
      let found = await scanSorted();
      if (!found.length && make) {
        await sleep(1500);
        found = await scanSorted();
      }
      if (!found.length && make) {
        const made = await data.createCollection();
        if (made) {
          const conf = made.getConfiguration();
          if (!await made.saveConfiguration({ ...conf, name, sidebar_display_mode: { mode: "hidden_completely" }, show_sidebar_items: false, show_cmdpal_items: false, custom: { ...conf.custom ?? {}, [marker]: true } })) {
            throw new Error("the hidden Jira collection could not be set up");
          }
          found = await scanSorted();
          if (!found.length) {
            const fresh = (await data.getAllCollections()).find((c) => c.getGuid() === made.getGuid());
            if (fresh) found = [fresh];
          }
        }
      }
      return found[0] ?? null;
    }
    __name(hiddenCollection, "hiddenCollection");
    async function recordNamed(col, name) {
      if (!col) return null;
      const scan = /* @__PURE__ */ __name(() => col.getAllRecords().then((all) => all.filter((r) => r.getName() === name)), "scan");
      let found = (await scan()).sort((a, b) => cmpStr(a.guid, b.guid));
      if (!found.length) {
        const guid = col.createRecord(name);
        if (guid) found = (await scan()).sort((a, b) => cmpStr(a.guid, b.guid));
        if (!found.length && guid) {
          const made = data.getRecord(guid);
          if (made) found = [made];
        }
      }
      return found[0] ?? null;
    }
    __name(recordNamed, "recordNamed");
    async function resolveCollections() {
      dataCol = await hiddenCollection(DATA_MARKER, "Jira data");
      stateRec = null;
      linksRec = null;
      for (const recName of ["state", "links"]) {
        const rec = await recordNamed(dataCol, recName);
        if (rec) ownRecords.add(rec.guid);
      }
      ticketsReady = null;
      ticketsCol = await hiddenCollection(TICKETS_MARKER, "Jira tickets", false);
      await scanHidden();
      await scanTickets();
    }
    __name(resolveCollections, "resolveCollections");
    async function scanHidden() {
      if (dataCol) hiddenGuids.add(dataCol.getGuid());
      for (const c of await data.getAllCollections()) {
        const guid = c.getGuid();
        if (!isHiddenData(c.getConfiguration())) {
          plainGuids.add(guid);
          continue;
        }
        hiddenGuids.add(guid);
        for (const r of await c.getAllRecords()) ownRecords.add(r.guid);
      }
    }
    __name(scanHidden, "scanHidden");
    async function scanTickets() {
      ticketsGuid = ticketsCol?.getGuid() ?? "";
      const col = ticketsCol;
      const all = col ? await col.getAllRecords() : [];
      ids.clear();
      for (const r of all) {
        ownRecords.add(r.guid);
        if (trashedGuids.has(r.guid)) continue;
        const id = r.prop(ticketProp("jira_id", "Jira id"))?.text();
        const prev = id ? ids.get(id) : void 0;
        if (id && (!prev || cmpStr(r.guid, prev) < 0)) ids.set(id, r.guid);
      }
    }
    __name(scanTickets, "scanTickets");
    const keepFound = /* @__PURE__ */ __name((p, forget) => p.then((rec) => {
      if (!rec) forget();
      return rec;
    }, (e) => {
      forget();
      throw e;
    }), "keepFound");
    let stateRec = null;
    const getStateRec = /* @__PURE__ */ __name(() => stateRec ??= keepFound(recordNamed(dataCol, "state"), () => stateRec = null), "getStateRec");
    const canonicalState = /* @__PURE__ */ __name((items, rec) => items.filter((l) => l.record.guid === rec.guid && l.props?.[STATE_META] != null).sort((a, b) => cmpStr(a.guid, b.guid))[0] ?? null, "canonicalState");
    let pendingState = null;
    const stateLine = /* @__PURE__ */ __name(() => pendingState ??= (async () => {
      const rec = await getStateRec();
      if (!rec) return null;
      const found = canonicalState(await rec.getLineItems(false), rec);
      if (found) return found;
      const made = await rec.createLineItem(null, null, "text", asSegs([{ type: "text", text: "state" }]), { [STATE_META]: "1" });
      if (!made) return null;
      return await data.getLineItem(made.guid) ?? made;
    })().finally(() => {
      pendingState = null;
    }), "stateLine");
    async function readState() {
      const rec = await getStateRec();
      const out = {};
      if (!rec) return out;
      const line = canonicalState(await rec.getLineItems(false), rec);
      for (const [k, v] of Object.entries(line?.props ?? {})) if (k.startsWith("jira.") && v != null) out[k] = v;
      return out;
    }
    __name(readState, "readState");
    async function setStateMetas(props) {
      const line = await stateLine();
      if (!line) return false;
      return line.setMetaProperties(props);
    }
    __name(setStateMetas, "setStateMetas");
    const setStateMeta = /* @__PURE__ */ __name((meta, value) => setStateMetas({ [meta]: value }), "setStateMeta");
    const numOrNull = /* @__PURE__ */ __name((v) => v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null, "numOrNull");
    const state = {
      /** The shared round start time, or null when no round ran yet. */
      getRound: /* @__PURE__ */ __name(async () => numOrNull((await readState())[ROUND_META]), "getRound"),
      /** @param {number} ms */
      setRound: /* @__PURE__ */ __name((ms) => setStateMeta(ROUND_META, ms), "setRound"),
      /** The watermark and fingerprint of one query id (`"links"` for the link batch).
       * @param {string} id */
      getWatermark: /* @__PURE__ */ __name(async (id) => {
        const s = await readState();
        const wm = numOrNull(s[wmKey(id)]);
        const fp = typeof s[fpKey(id)] === "string" ? (
          /** @type {string} */
          s[fpKey(id)]
        ) : null;
        return wm == null && fp == null ? null : { wm, fp };
      }, "getWatermark"),
      /** @param {string} id @param {number | null} wm @param {string | null} [fp] */
      setWatermark: /* @__PURE__ */ __name((id, wm, fp = null) => setStateMetas({ [wmKey(id)]: wm, [fpKey(id)]: fp }), "setWatermark"),
      /** Clears the link watermark and its fingerprint; a re-index invalidates the batch age. */
      clearLinksWatermark: /* @__PURE__ */ __name(() => setStateMetas({ [wmKey("links")]: null, [fpKey("links")]: null }), "clearLinksWatermark"),
      getReconciled: /* @__PURE__ */ __name(async () => numOrNull((await readState())[RECONCILED_META]), "getReconciled"),
      /** @param {number} ms */
      setReconciled: /* @__PURE__ */ __name((ms) => setStateMeta(RECONCILED_META, ms), "setReconciled")
    };
    const entries = /* @__PURE__ */ new Map();
    const selfWrites = expiring(SELF_WRITE_TTL_MS);
    const recentEdits = expiring(EDIT_WINDOW_MS);
    let linksRec = null;
    const getLinksRec = /* @__PURE__ */ __name(() => linksRec ??= keepFound(recordNamed(dataCol, "links"), () => linksRec = null), "getLinksRec");
    function entryFrom(guid, props) {
      const raw = props?.[LINK_META];
      if (typeof raw !== "string") return null;
      let v;
      try {
        v = JSON.parse(raw);
      } catch {
        return null;
      }
      if (!v || typeof v.line !== "string" || !isIssueKey(v.key)) return null;
      return { guid, line: v.line, page: typeof v.page === "string" ? v.page : "", key: v.key, title: typeof v.title === "string" ? v.title : "", off: v.off === true, ...LEVELS.includes(v.level) ? { level: v.level } : {}, ...typeof v.site === "string" && v.site ? { site: v.site } : {} };
    }
    __name(entryFrom, "entryFrom");
    const metaOf = /* @__PURE__ */ __name((e) => JSON.stringify({ line: e.line, page: e.page, key: e.key, title: e.title, ...e.level ? { level: e.level } : {}, ...e.site ? { site: e.site } : {}, ...e.off ? { off: true } : {} }), "metaOf");
    let building = null;
    const putEntry = /* @__PURE__ */ __name((e) => {
      entries.set(ekey(e.line, e.key), e);
      building?.set(ekey(e.line, e.key), e);
    }, "putEntry");
    const dropEntry = /* @__PURE__ */ __name((e) => {
      entries.delete(ekey(e.line, e.key));
      building?.set(ekey(e.line, e.key), null);
    }, "dropEntry");
    async function rebuildIndex() {
      const next = /* @__PURE__ */ new Map();
      building = next;
      try {
        const rec = await getLinksRec();
        for (const l of rec ? await rec.getLineItems(false) : []) {
          const e = entryFrom(l.guid, l.props);
          if (e && !next.has(ekey(e.line, e.key))) next.set(ekey(e.line, e.key), e);
        }
        entries.clear();
        for (const [k, e] of next) if (e) entries.set(k, e);
      } finally {
        if (building === next) building = null;
      }
    }
    __name(rebuildIndex, "rebuildIndex");
    async function add(lineGuid, key, title, level) {
      const line = await data.getLineItem(lineGuid);
      if (!line) return false;
      const page = line.record?.guid ?? "";
      const existing = entries.get(ekey(lineGuid, key));
      const pin = level ?? existing?.level;
      const site = existing ? existing.site : normalizeSite(getSite());
      const meta = metaOf({ line: lineGuid, page, key, title, off: false, level: pin, site });
      if (existing?.guid) {
        const l = await data.getLineItem(existing.guid);
        if (l) {
          if (!await l.setMetaProperty(LINK_META, meta)) {
            existing.page = page;
            putEntry(existing);
            return false;
          }
          existing.title = title;
          existing.page = page;
          existing.off = false;
          if (pin) existing.level = pin;
          putEntry(existing);
          return true;
        }
      }
      const rec = await getLinksRec();
      if (!rec) return false;
      const made = await rec.createLineItem(null, null, "text", asSegs([{ type: "text", text: key }]), { [LINK_META]: meta });
      if (!made) return false;
      putEntry({ guid: made.guid, line: lineGuid, page, key, title, off: false, ...pin ? { level: pin } : {}, ...site ? { site } : {} });
      return true;
    }
    __name(add, "add");
    async function patchEntry(entry, patch) {
      const before = { off: entry.off, level: entry.level, site: entry.site };
      const apply = /* @__PURE__ */ __name((v) => {
        Object.assign(entry, v);
        if (entry.level === void 0) delete entry.level;
        if (entry.site === void 0) delete entry.site;
        putEntry(entry);
      }, "apply");
      apply(patch);
      const l = entry.guid ? await data.getLineItem(entry.guid) : null;
      if (!l || await l.setMetaProperty(LINK_META, metaOf(entry))) return true;
      apply(before);
      return false;
    }
    __name(patchEntry, "patchEntry");
    const markOff = /* @__PURE__ */ __name((entry) => patchEntry(entry, { off: true }), "markOff");
    const dropPin = /* @__PURE__ */ __name((entry) => patchEntry(entry, { level: void 0 }), "dropPin");
    async function removeOne(entry) {
      dropEntry(entry);
      const l = entry.guid ? await data.getLineItem(entry.guid) : null;
      if (!l || await l.delete()) return true;
      putEntry(entry);
      return false;
    }
    __name(removeOne, "removeOne");
    async function removeWhere(drop) {
      let ok = true;
      for (const e of [...entries.values()]) if (drop(e) && !await removeOne(e)) ok = false;
      return ok;
    }
    __name(removeWhere, "removeWhere");
    async function dropTrashedPage(recordGuid) {
      let ok = true;
      for (const e of [...entries.values()]) {
        if (e.off || e.page !== recordGuid) continue;
        const line = await data.getLineItem(e.line);
        const now = line?.record?.guid;
        if (now && now !== recordGuid) {
          if (!await add(e.line, e.key, e.title)) ok = false;
        } else if (!await removeOne(e)) ok = false;
      }
      return ok;
    }
    __name(dropTrashedPage, "dropTrashedPage");
    const index = /* @__PURE__ */ __name(() => [...entries.values()].filter((e) => !e.off), "index");
    async function eligibleForPaste(lineGuid) {
      const line = await data.getLineItem(lineGuid);
      if (!line || ownRecords.has(line.record?.guid ?? "")) return false;
      const { ancestors } = await line.getTreeContext();
      if (ancestors.some((a) => a.props?.[MARKER_META] != null)) return false;
      const rec = data.getRecord(line.record?.guid ?? "");
      if (!rec) return true;
      const region = pluginRegion(await rec.getLineItems(false), line.record?.guid ?? "");
      return !region.roots.has((ancestors.at(-1) ?? line).guid);
    }
    __name(eligibleForPaste, "eligibleForPaste");
    async function readSegments(lineGuid) {
      const line = await data.getLineItem(lineGuid);
      return line && Array.isArray(line.segments) ? [...line.segments] : null;
    }
    __name(readSegments, "readSegments");
    async function replaceSegments(lineGuid, segments, expected) {
      const line = await data.getLineItem(lineGuid);
      if (!line || JSON.stringify(line.segments) !== JSON.stringify(expected)) return false;
      selfWrites.set(lineGuid, JSON.stringify(segments));
      return line.setSegments(asSegs(segments));
    }
    __name(replaceSegments, "replaceSegments");
    async function write(lineGuid, text, expected) {
      if (!await eligibleForPaste(lineGuid)) return false;
      const read = expected ?? await readSegments(lineGuid);
      return read !== null && Boolean(await replaceSegments(lineGuid, [{ type: "text", text }], read));
    }
    __name(write, "write");
    async function insertAfter(lineGuid, segments) {
      const line = await data.getLineItem(lineGuid);
      const rec = line ? data.getRecord(line.record?.guid ?? "") : null;
      if (!line || !rec) return null;
      const parent = line.parent_guid ? await data.getLineItem(line.parent_guid) : null;
      if (line.parent_guid && !parent) return null;
      const made = await rec.createLineItem(parent, line, "text", asSegs(segments), null);
      if (made) selfWrites.set(made.guid, JSON.stringify(segments));
      return made;
    }
    __name(insertAfter, "insertAfter");
    function isSelfWrite(lineGuid, segments) {
      const sig = selfWrites.get(lineGuid);
      return sig !== void 0 && JSON.stringify(segments) === sig;
    }
    __name(isSelfWrite, "isSelfWrite");
    const recentlyEdited = /* @__PURE__ */ __name((lineGuid) => recentEdits.get(lineGuid) !== void 0, "recentlyEdited");
    async function rewrite(lineGuid, key, oldTitle, newTitle) {
      const edited = recentlyEdited(lineGuid);
      const read = edited ? null : await readSegments(lineGuid);
      const site = getSite();
      const current = read ?? [];
      const idxs = [];
      for (let i = 0; i < current.length; i++) {
        const s = (
          /** @type {any} */
          current[i]
        );
        if (s.type === "linkobj" && keysOf(s, site).some((k) => k.key === key)) idxs.push(i);
      }
      const shownTitles = idxs.map((i) => (
        /** @type {any} */
        current[i].text
      ));
      const shownTitle = shownTitles.some((t) => typeof t?.title === "string" && t.title === oldTitle) ? oldTitle : typeof shownTitles[0]?.title === "string" ? shownTitles[0].title : "";
      const otherSite = idxs.length === 0 && current.some((s) => linkedKeys(s).some((k) => k.key === key));
      const action = rewriteAction({ recentlyEdited: edited, present: idxs.length > 0, otherSite, shownTitle, oldTitle, newTitle });
      if (action === "detached") {
        const e = entries.get(ekey(lineGuid, key));
        if (idxs.length === 0) {
          if (!await removeWhere((x) => x.line === lineGuid && x.key === key)) return "deferred";
        } else if (e && !await markOff(e)) return "deferred";
        return "detached";
      }
      if (action === "indexed") return await add(lineGuid, key, newTitle) ? "written" : "deferred";
      if (action !== "written") return action;
      const next = [...current];
      for (const i of idxs) {
        const cur = (
          /** @type {any} */
          current[i].text
        );
        if (typeof cur?.title === "string" && cur.title !== oldTitle) continue;
        next[i] = { type: "linkobj", text: { ...typeof cur === "object" && cur ? cur : {}, link: typeof cur?.link === "string" ? cur.link : browseUrl(site, key), title: newTitle } };
      }
      if (!await replaceSegments(lineGuid, next, read)) return "deferred";
      if (!await add(lineGuid, key, newTitle)) return "deferred";
      return "written";
    }
    __name(rewrite, "rewrite");
    const namedKeys = /* @__PURE__ */ __name(() => new Set([...entries.values()].map((e) => e.key)), "namedKeys");
    const settled = /* @__PURE__ */ __name(() => building === null && !resolving, "settled");
    const pins = /* @__PURE__ */ __name(() => {
      const out = /* @__PURE__ */ new Map();
      const here = normalizeSite(getSite());
      for (const e of entries.values()) if (e.level && (!e.site || e.site === here)) out.set(e.key, [...out.get(e.key) ?? [], e.level]);
      return out;
    }, "pins");
    const lines = { index, add, pins, eligibleForPaste, readSegments, replaceSegments, write, insertAfter, isSelfWrite, rewrite, namedKeys, settled, isHidden: /* @__PURE__ */ __name((g) => isHiddenEvent(g), "isHidden") };
    const PART_ORDER = (
      /** @type {const} */
      ["fields", "description", "comments"]
    );
    const MARKER_TEXTS = { fields: "\u2014 Jira fields (updated by the plugin) \u2014", description: "\u2014 Jira description (updated by the plugin) \u2014", comments: "\u2014 Jira comments (updated by the plugin) \u2014" };
    const TICKET_FIELDS = [
      { id: "jira_id", label: "Jira id", type: "text" },
      { id: "key", label: "Key", type: "text" },
      { id: "jira_hash", label: "Jira hash", type: "text" }
    ].map((f) => (
      /** @type {Record<string, any>} */
      { icon: "", many: false, read_only: false, active: true, ...f }
    ));
    const ticketId = /* @__PURE__ */ __name((key) => `${normalizeSite(getSite())}/${key}`, "ticketId");
    function ticketProp(id, fallback) {
      return propName(ticketsCol?.getConfiguration() ?? null, id, fallback);
    }
    __name(ticketProp, "ticketProp");
    async function provision(col) {
      const conf = col.getConfiguration();
      const fields = [...conf.fields ?? []];
      let changed = false;
      for (const spec of TICKET_FIELDS) {
        const have = fields.find((f) => f.id === spec.id) ?? fields.find((f) => f.label === spec.label);
        if (have) {
          if (have.type !== spec.type) throw new Error(`the "${spec.label}" property has an incompatible type`);
          continue;
        }
        fields.push(spec);
        changed = true;
      }
      if (!changed) return null;
      if (!await col.saveConfiguration({ ...conf, fields: (
        /** @type {PropertyField[]} */
        /** @type {unknown} */
        fields
      ) })) throw new Error("the collection properties could not be saved");
      return (await data.getAllCollections()).find((c) => c.getGuid() === col.getGuid()) ?? null;
    }
    __name(provision, "provision");
    const ensureTickets = /* @__PURE__ */ __name(() => ticketsReady ??= (async () => {
      let col = await hiddenCollection(TICKETS_MARKER, "Jira tickets");
      if (!col) throw new Error("the tickets collection is not available");
      ticketsGuid = col.getGuid();
      hiddenGuids.add(ticketsGuid);
      col = await provision(col) ?? col;
      ticketsCol = col;
      await scanTickets();
      return col;
    })().catch((e) => {
      ticketsReady = null;
      throw e;
    }), "ensureTickets");
    const deleteSubtrees = /* @__PURE__ */ __name(async (items, byGuid) => {
      const depthOf = /* @__PURE__ */ __name((i) => ancestorsOf(i, byGuid).length, "depthOf");
      const chains = new Map(items.map((i) => [i.guid, ancestorsOf(i, byGuid).map((a) => a.guid)]));
      for (const i of [...items].sort((a, b) => depthOf(b) - depthOf(a))) {
        const parent = i.parent_guid ?? "", recGuid = i.record?.guid, chain = chains.get(i.guid) ?? [];
        const fresh = await data.getLineItem(i.guid);
        if (!fresh || (fresh.parent_guid ?? "") !== parent || recGuid && fresh.record?.guid !== recGuid) continue;
        const now = (await fresh.getTreeContext()).ancestors.map((a) => a.guid);
        if (now.length !== chain.length || now.some((g, k) => g !== chain[k])) continue;
        if (!await fresh.delete()) throw new Error("a plugin line could not be deleted");
      }
    }, "deleteSubtrees");
    async function writePart(rec, name, md) {
      let all = await rec.getLineItems(false);
      let part = partOf(all, name);
      if (!part.marker) {
        if (!md) return;
        const afterItem = PART_ORDER.slice(0, PART_ORDER.indexOf(name)).reverse().map((n) => partOf(all, n).last).find(Boolean) ?? null;
        const made = await rec.createLineItem(null, afterItem, "text", asSegs([{ type: "text", text: MARKER_TEXTS[name] }]), { [MARKER_META]: name });
        if (!made) throw new Error(`the ${name} marker line was not created`);
        for (let w = 0; w < 12 && !part.marker; w++) {
          all = await rec.getLineItems(false);
          part = partOf(all, name);
          if (!part.marker) await sleep(750);
        }
        if (!part.marker) throw new Error(`the ${name} marker line never became visible within 9 s`);
      }
      if (md && !await rec.insertFromMarkdown(md, null, part.marker)) throw new Error(`the ${name} markdown was not written`);
      const now = partOf(await rec.getLineItems(false), name);
      const gone = all.filter((i) => i.guid !== part.marker.guid && part.inPart(i)).map((i) => now.byGuid.get(i.guid)).filter((i) => i && now.inPart(i));
      await deleteSubtrees(gone, now.byGuid);
    }
    __name(writePart, "writePart");
    let orphanSeen = /* @__PURE__ */ new Set();
    const tickets = {
      /** The current site's stored rows one plan compares against: only whole issue keys. */
      rows: /* @__PURE__ */ __name(async () => {
        await refreshIds();
        const prefix = ticketId("");
        const out = [];
        for (const [id, guid] of ids) {
          const key = id.slice(prefix.length);
          if (!id.startsWith(prefix) || !isIssueKey(key)) continue;
          out.push({ key, ...readStamp(data.getRecord(guid)?.prop(ticketProp("jira_hash", "Jira hash"))?.text()) });
        }
        return out;
      }, "rows"),
      /**
       * Creates or updates the one record of a site plus key. A property is written only when
       * `own.values` has it; a body part only when `rendered` has its markdown. The stamp is written
       * LAST, only after every part write succeeded: a failed write throws with the old stamp intact,
       * so plan() redoes the issue instead of skipping it on a half-written record (53o).
       * @param {any} issue @param {{ hash: string, stamp?: string, values: Record<string, any> }} own @param {Record<string, string>} rendered
       */
      upsert: /* @__PURE__ */ __name(async (issue, own, rendered) => {
        await ensureTickets();
        await refreshIds();
        const id = ticketId(issue.key);
        let rec = ids.has(id) ? data.getRecord(
          /** @type {string} */
          ids.get(id)
        ) : null;
        if (!rec) {
          const guid = (
            /** @type {PluginCollectionAPI} */
            ticketsCol.createRecord(issue.key)
          );
          if (!guid) throw new Error(`the record for ${issue.key} was not created`);
          rec = data.getRecord(guid);
          if (!rec) throw new Error(`the record for ${issue.key} vanished after creation`);
          ids.set(id, guid);
          ownRecords.add(guid);
        }
        const set = /* @__PURE__ */ __name((fieldId, label, v2) => rec.prop(ticketProp(fieldId, label))?.set(v2), "set");
        const v = own.values ?? {};
        set("jira_id", "Jira id", id);
        set("key", "Key", issue.key);
        if ("summary" in v) rec.prop("title")?.set(v.summary ?? "");
        const live2 = data.getRecord(rec.guid) ?? rec;
        if (rendered && typeof rendered.fieldsMd === "string") await writePart(live2, "fields", rendered.fieldsMd);
        if (rendered && typeof rendered.descriptionMd === "string") await writePart(live2, "description", rendered.descriptionMd);
        if (rendered && typeof rendered.commentsMd === "string") await writePart(live2, "comments", rendered.commentsMd);
        set("jira_hash", "Jira hash", own.stamp ?? own.hash);
        return true;
      }, "upsert"),
      /** The record guid of a key on the current site, or null. @param {string} key */
      guidOf: /* @__PURE__ */ __name((key) => ids.get(ticketId(key)) ?? null, "guidOf"),
      /** A copy of the id to guid map: callers may keep it. */
      ids: /* @__PURE__ */ __name(() => new Map(ids), "ids"),
      /**
       * The daily orphan pass (kvl7.9): trashes a ticket record that no link-index entry (off ones too), no
       * result-note region key of this round, no upsert of this round for a target and no reference names.
       * A record goes only when its id was an orphan in the previous pass too, at most `max` trash calls
       * per pass, one at a time, and the round lock, the settled index, the entries and a getBackReferences
       * of kind "line" (a ref or an embed in any live note) are checked right before each one. A trash counts
       * when its record.updated event took the id out of the map; one with no event stays a candidate and is
       * tried again next pass. The caller owns the gates of the round (a Stop, a failed read, linkAborted).
       * @param {{ regionKeys: Set<string>, skip: Set<string>, ownsRound: () => Promise<boolean>, max: number }} o
       * @returns {Promise<{ trashed: number, candidates: number }>} `candidates` are the orphans of two passes in a row
       */
      trashOrphans: /* @__PURE__ */ __name(async ({ regionKeys, skip, ownsRound, max }) => {
        if (!lines.settled() || !await ownsRound()) return { trashed: 0, candidates: 0 };
        const keyOf = /* @__PURE__ */ __name((id) => id.slice(id.lastIndexOf("/") + 1), "keyOf");
        const named = /* @__PURE__ */ __name((key) => lines.namedKeys().has(key) || regionKeys.has(key) || skip.has(key), "named");
        const orphans = [...ids.keys()].filter((id) => !named(keyOf(id)));
        const ripe = orphans.filter((id) => orphanSeen.has(id));
        orphanSeen = new Set(orphans);
        let trashed = 0;
        let tried = 0;
        for (const id of ripe) {
          if (tried >= max) break;
          const guid = ids.get(id);
          const rec = guid ? data.getRecord(guid) : null;
          if (!guid || !rec || named(keyOf(id))) continue;
          if (!lines.settled() || !await ownsRound()) break;
          let refs;
          try {
            refs = await rec.getBackReferences();
          } catch {
            continue;
          }
          if (refs.some((r) => r.kind === "line")) continue;
          if (!lines.settled() || ids.get(id) !== guid || named(keyOf(id))) continue;
          tried++;
          try {
            rec.trash();
          } catch (e) {
            report(e);
            break;
          }
          for (let w = 0; w < 4 && ids.get(id) === guid; w++) await sleep(250);
          if (ids.get(id) !== guid) trashed++;
        }
        return { trashed, candidates: ripe.length };
      }, "trashOrphans")
    };
    const RESULT_MARKER_TEXT = "\u2014 Jira query results (updated by the plugin) \u2014";
    const resultLines = /* @__PURE__ */ __name((region) => region.cut < 0 ? [] : region.topLevel.slice(region.cut + 1).filter((i) => i.props?.[RESULT_META] != null), "resultLines");
    let embedsOk = false;
    const embedSelfCheck = /* @__PURE__ */ __name(async () => {
      try {
        const rec = await getStateRec();
        const target = await stateLine();
        if (!rec || !target) return false;
        const made = await rec.createLineItem(null, null, "transclusion", null, { itemref: target.guid });
        if (!made) return false;
        let back = await data.getLineItem(made.guid);
        if (!back) {
          await sleep(750);
          back = await data.getLineItem(made.guid);
        }
        const ok = back?.type === "transclusion" && back.props?.itemref === target.guid;
        await (await data.getLineItem(made.guid))?.delete();
        return ok;
      } catch {
        return false;
      }
    }, "embedSelfCheck");
    const embeds = {
      /** Whether the startup self-check passed on this load. */
      ok: /* @__PURE__ */ __name(() => embedsOk, "ok"),
      /**
       * The one owner of the embed child of a result line: among the line's direct transclusion children
       * exactly one has `props.itemref === recordGuid` (made as the first child when missing); a duplicate
       * and a child that embeds another ticket record go, through deleteSubtrees. Every other child stays,
       * a transclusion of a non-ticket record included. Only own lines are read (pluginRegion): the lines
       * of an embedded record that a note read lists are never candidates. A null `recordGuid` means the
       * line shows no card (level minimal): every ticket-card child goes and none is made. No-op returning
       * false with embeds off, or when the line is not visible yet (the next write finds it).
       * @param {string} lineGuid @param {string | null} recordGuid @param {string} [noteGuid] the note of the line; read from the line when absent
       * @param {any} [held] the handle of a line the caller just made or read: a fresh line is not readable by guid yet, and the child goes below this handle
       * @returns {Promise<boolean>} true when the line holds the embed
       */
      ensure: /* @__PURE__ */ __name(async (lineGuid, recordGuid, noteGuid, held) => {
        if (!embedsOk) return false;
        const line = held ?? await data.getLineItem(lineGuid);
        const rec = data.getRecord(noteGuid ?? line?.record?.guid ?? "");
        if (!line || !rec) return false;
        const region = pluginRegion(await rec.getLineItems(false), rec.guid);
        const ticketGuids = new Set(ids.values());
        const children = region.embedsOf(lineGuid);
        const [keep2, ...dupes] = children.filter((i) => i.props?.itemref === recordGuid);
        const stale2 = children.filter((i) => i.props?.itemref !== recordGuid && ticketGuids.has(i.props?.itemref));
        if (recordGuid && !keep2 && !await rec.createLineItem(line, null, "transclusion", null, { itemref: recordGuid })) throw new Error(`the embed line below ${lineGuid} was not created`);
        await deleteSubtrees([...dupes, ...stale2], region.byGuid);
        return true;
      }, "ensure")
    };
    const results = {
      /** The result keys the note's region holds, display order; { gone: true } when the note is missing or trashed. No write. @param {string} noteGuid */
      read: /* @__PURE__ */ __name(async (noteGuid) => {
        const rec = data.getRecord(noteGuid);
        if (!rec) return { gone: (
          /** @type {const} */
          true
        ) };
        return { keys: [...new Set(resultLines(pluginRegion(await rec.getLineItems(false), noteGuid)).map((l) => String(l.props[RESULT_META])))] };
      }, "read"),
      /**
       * Makes the region hold exactly one link line per entry, in entry order, by diffing the region's
       * result lines against the entries: a missing key is created after its predecessor, a changed
       * line gets its segments through replaceSegments, a misplaced one is moved, and a line whose
       * key left (or a duplicate) is deleted with its children. Nothing above the marker and no
       * top-level line without `jira.rkey` is read or written; the marker is appended after the last
       * top-level line when absent. An entry without a title keeps the shown title (a new line shows
       * the key until a title source supplies one). Deletes act on a re-read, so a line the user moved
       * out of the region meanwhile stays (by7.1); a refused delete throws (by7.3).
       * @param {string} noteGuid @param {ResultEntry[]} entries
       */
      write: /* @__PURE__ */ __name(async (noteGuid, entries2) => {
        const rec = data.getRecord(noteGuid);
        if (!rec) return { gone: (
          /** @type {const} */
          true
        ) };
        const want = /* @__PURE__ */ new Map();
        for (const e of entries2) if (!want.has(e.key)) want.set(e.key, e);
        let region = pluginRegion(await rec.getLineItems(false), noteGuid);
        if (!region.marker) {
          if (!want.size) return { keys: [], changed: 0 };
          const made = await rec.createLineItem(null, region.topLevel.at(-1) ?? null, "text", asSegs([{ type: "text", text: RESULT_MARKER_TEXT }]), { [MARKER_META]: "results" });
          if (!made) throw new Error("the results marker line was not created");
          for (let w = 0; w < 12 && !region.marker; w++) {
            region = pluginRegion(await rec.getLineItems(false), noteGuid);
            if (!region.marker) await sleep(750);
          }
          if (!region.marker) throw new Error("the results marker line never became visible within 9 s");
        }
        const keep2 = /* @__PURE__ */ new Map();
        const doomed = [];
        for (const l of resultLines(region)) {
          const k = String(l.props[RESULT_META]);
          if (want.has(k) && !keep2.has(k)) keep2.set(k, l);
          else doomed.push(l);
        }
        const seq = [region.marker.guid, ...resultLines(region).filter((l) => keep2.get(String(l.props[RESULT_META])) === l).map((l) => l.guid)];
        let changed = 0;
        const lineOf = /* @__PURE__ */ new Map();
        let prev = region.marker;
        for (const [key, e] of want) {
          const line = keep2.get(key);
          if (!line) {
            const made = await rec.createLineItem(null, prev, "text", asSegs(resultSegments({ title: e.title ?? key, url: e.url })), { [RESULT_META]: key });
            if (!made) throw new Error(`the result line of ${key} was not created`);
            seq.splice(seq.indexOf(prev.guid) + 1, 0, made.guid);
            changed++;
            prev = made;
            lineOf.set(key, made);
            continue;
          }
          const next = resultSegments({ title: e.title ?? line.segments?.[0]?.text?.title ?? key, url: e.url });
          if (JSON.stringify(next) !== JSON.stringify(line.segments) && await replaceSegments(line.guid, next, line.segments)) changed++;
          const at = seq.indexOf(line.guid);
          if (seq[at - 1] !== prev.guid) {
            const fresh = await data.getLineItem(line.guid);
            if (!fresh || !await fresh.move(null, prev)) throw new Error(`the result line of ${key} could not be moved`);
            seq.splice(at, 1);
            seq.splice(seq.indexOf(prev.guid) + 1, 0, line.guid);
            changed++;
          }
          prev = line;
          lineOf.set(key, line);
        }
        const ticketGuids = new Set(ids.values());
        for (const [key, e] of want) {
          if (e.recordGuid === void 0) continue;
          const line = lineOf.get(key);
          if (e.recordGuid === null && !region.embedsOf(line.guid).some((i) => ticketGuids.has(i.props?.itemref))) continue;
          await embeds.ensure(line.guid, e.recordGuid, noteGuid, line);
        }
        if (doomed.length) {
          const doomedIds = new Set(doomed.map((l) => l.guid));
          const held = [...region.byGuid.values()].filter((i) => doomedIds.has(i.guid) || ancestorsOf(i, region.byGuid).some((a) => doomedIds.has(a.guid)));
          const now = pluginRegion(await rec.getLineItems(false), noteGuid);
          await deleteSubtrees(held.map((i) => now.byGuid.get(i.guid)).filter((i) => i && now.inRegion(i)), now.byGuid);
          changed += doomed.length;
        }
        return { keys: [...want.keys()], changed };
      }, "write")
    };
    let tickRead = null;
    const collectionsThisTick = /* @__PURE__ */ __name(() => {
      if (!tickRead) {
        tickRead = data.getAllCollections();
        queueMicrotask(() => {
          tickRead = null;
        });
      }
      return tickRead;
    }, "collectionsThisTick");
    async function syncRecordEvent(ev) {
      if (!ev.recordGuid) return;
      const n = ++eventSeq;
      lastEvent.set(ev.recordGuid, n);
      try {
        await applyRecordEvent(ev, n);
      } finally {
        if (lastEvent.get(ev.recordGuid) === n) lastEvent.delete(ev.recordGuid);
      }
    }
    __name(syncRecordEvent, "syncRecordEvent");
    const lastEvent = /* @__PURE__ */ new Map();
    let eventSeq = 0;
    async function applyRecordEvent(ev, n) {
      const trashed = ev.eventName === "record.updated" && ev.trashed === true;
      const inTickets = !trashed && ticketsGuid !== "" && ev.collectionGuid === ticketsGuid;
      if (!inTickets && !ownRecords.has(ev.recordGuid)) return;
      if (trashed) trashedGuids.add(ev.recordGuid);
      else trashedGuids.delete(ev.recordGuid);
      const drop = /* @__PURE__ */ __name(() => {
        for (const [id2, g] of ids) if (g === ev.recordGuid) {
          ids.delete(id2);
          lostIds.add(id2);
        }
      }, "drop");
      drop();
      if (!inTickets) return;
      const conf = (await collectionsThisTick()).find((c) => c.getGuid() === ev.collectionGuid)?.getConfiguration();
      if (lastEvent.get(ev.recordGuid) !== n) return;
      drop();
      const id = data.getRecord(ev.recordGuid)?.prop(propName(conf, "jira_id", "Jira id"))?.text();
      if (!id) return;
      ownRecords.add(ev.recordGuid);
      const prev = ids.get(id);
      if (!prev || cmpStr(ev.recordGuid, prev) < 0) ids.set(id, ev.recordGuid);
      lostIds.delete(id);
    }
    __name(applyRecordEvent, "applyRecordEvent");
    async function refreshIds() {
      if (!lostIds.size || !ticketsCol) return;
      const seen = [...lostIds];
      await scanTickets();
      for (const id of seen) lostIds.delete(id);
    }
    __name(refreshIds, "refreshIds");
    async function indexLine(line) {
      const site = getSite();
      let added = 0;
      for (const s of line.segments ?? []) {
        if (s.type !== "linkobj") continue;
        const title = typeof /** @type {any} */
        s.text?.title === "string" ? (
          /** @type {any} */
          s.text.title
        ) : "";
        for (const k of keysOf(s, site)) {
          if (entries.has(ekey(line.guid, k.key))) continue;
          if (await add(line.guid, k.key, title)) added++;
        }
      }
      return added;
    }
    __name(indexLine, "indexLine");
    async function reIndexLine(lineGuid) {
      if (!await eligibleForPaste(lineGuid)) return 0;
      const line = await data.getLineItem(lineGuid);
      if (!line || !Array.isArray(line.segments)) return 0;
      return indexLine(line);
    }
    __name(reIndexLine, "reIndexLine");
    async function reIndexRecord(recordGuid) {
      const rec = data.getRecord(recordGuid);
      if (!rec || ownRecords.has(recordGuid)) return;
      const all = await rec.getLineItems(false);
      const region = pluginRegion(all, recordGuid);
      let added = 0;
      for (const item of region.own) {
        if (item.record?.guid !== recordGuid) continue;
        if (region.inRegion(item)) continue;
        if (!Array.isArray(item.segments)) continue;
        added += await indexLine(item);
      }
      if (added) await state.clearLinksWatermark();
    }
    __name(reIndexRecord, "reIndexRecord");
    const isHiddenEvent = /* @__PURE__ */ __name((collectionGuid) => collectionGuid != null && hiddenGuids.has(collectionGuid), "isHiddenEvent");
    async function classify(guid) {
      const c = (await collectionsThisTick()).find((x) => x.getGuid() === guid);
      if (!c) return;
      if (isHiddenData(c.getConfiguration())) hiddenGuids.add(guid);
      else plainGuids.add(guid);
    }
    __name(classify, "classify");
    const gated = /* @__PURE__ */ __name((fn) => (ev) => {
      const guid = ev.collectionGuid;
      const run = /* @__PURE__ */ __name((e) => {
        if (e.recordGuid && isHiddenEvent(e.collectionGuid)) ownRecords.add(e.recordGuid);
        fn(e);
      }, "run");
      if (!guid || hiddenGuids.has(guid) || plainGuids.has(guid)) run(ev);
      else guarded(classify(guid).then(() => run(ev)));
    }, "gated");
    const subIds = [];
    const listen = /* @__PURE__ */ __name((name, fn, options) => {
      const id = (
        /** @type {any} */
        events.on(name, fn, options)
      );
      if (id != null) subIds.push(id);
    }, "listen");
    const listenGated = /* @__PURE__ */ __name((name, fn, options) => listen(name, gated(fn), options), "listenGated");
    await resolveCollections();
    await rebuildIndex();
    listen("lineitem.created", (ev) => {
      if (ev.collectionGuid !== dataCol?.getGuid() || !ev.lineItemGuid) return;
      const e = entryFrom(ev.lineItemGuid, ev.metaProperties);
      if (e) putEntry(e);
    }, { collection: "*" });
    listen("lineitem.updated", (ev) => {
      if (ev.collectionGuid !== dataCol?.getGuid() || !ev.lineItemGuid) return;
      const changed = ev.metaProperties;
      if (!changed || !(LINK_META in changed)) return;
      const e = entryFrom(ev.lineItemGuid, changed);
      if (e) putEntry(e);
      else guarded(removeWhere((x) => x.guid === ev.lineItemGuid));
    }, { collection: "*" });
    listen("lineitem.deleted", (ev) => {
      if (ev.collectionGuid !== dataCol?.getGuid() || !ev.lineItemGuid) return;
      guarded(removeWhere((x) => x.guid === ev.lineItemGuid));
    }, { collection: "*" });
    listen("lineitem.undeleted", (ev) => {
      if (ev.collectionGuid !== dataCol?.getGuid() || !ev.lineItemGuid) return;
      const guid = ev.lineItemGuid;
      guarded((async () => {
        const l = await data.getLineItem(guid);
        const e = l ? entryFrom(l.guid, l.props) : null;
        if (e) putEntry(e);
      })());
    }, { collection: "*" });
    listenGated("lineitem.deleted", (ev) => {
      if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
      const guid = ev.lineItemGuid;
      if (!guid) return;
      guarded(removeWhere((e) => !e.off && e.line === guid));
      for (const e of entries.values()) if (e.off && e.line === guid && e.level) guarded(dropPin(e));
    }, { collection: "*" });
    listenGated("lineitem.updated", (ev) => {
      if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
      const guid = ev.lineItemGuid;
      if (!guid) return;
      const edited = ev.getSegments();
      if (edited && lines.isSelfWrite(guid, edited)) return;
      recentEdits.set(guid, true);
      if (!ev.hasSegments() || !edited) return;
      const present = /* @__PURE__ */ new Set();
      const here = normalizeSite(getSite());
      const hostOf = /* @__PURE__ */ new Map();
      for (const s of edited) for (const k of linkedKeys(s)) {
        present.add(k.key);
        if (!hostOf.has(k.key) || k.host === here) hostOf.set(k.key, k.host);
      }
      guarded((async () => {
        await removeWhere((e) => e.line === guid && !present.has(e.key));
        for (const e of [...entries.values()]) {
          const host = e.line === guid && e.level ? hostOf.get(e.key) : void 0;
          if (host && host !== (e.site ?? here)) await patchEntry(e, { site: host });
        }
      })());
    }, { collection: "*" });
    listenGated("lineitem.undeleted", (ev) => {
      if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
      const guid = ev.lineItemGuid;
      if (!guid) return;
      guarded(reIndexLine(guid).then((added) => added ? state.clearLinksWatermark() : void 0));
    }, { collection: "*" });
    listenGated("lineitem.moved", (ev) => {
      if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
      const guid = ev.lineItemGuid;
      if (!guid) return;
      guarded((async () => {
        const line = await data.getLineItem(guid);
        if (!line) return;
        const page = line.record?.guid ?? "";
        const moved = /* @__PURE__ */ new Set([guid, ...(await line.getTreeContext()).descendants.map((d) => d.guid)]);
        for (const e of lines.index()) if (moved.has(e.line) && e.page !== page) await add(e.line, e.key, e.title);
      })());
    }, { collection: "*" });
    listenGated("record.updated", (ev) => {
      guarded(syncRecordEvent(ev));
      if (!ev.source.isLocal || isHiddenEvent(ev.collectionGuid)) return;
      if (ev.trashed === true && ev.recordGuid) guarded(dropTrashedPage(ev.recordGuid));
      else if (ev.trashed === false && ev.recordGuid) guarded(reIndexRecord(ev.recordGuid));
    }, { collection: "*" });
    listenGated("record.created", (ev) => guarded(syncRecordEvent(ev)), { collection: "*" });
    listen("record.moved", (ev) => guarded(syncRecordEvent(ev)), { collection: "*" });
    let resolving = false;
    let resolveAgain = false;
    const reresolve = /* @__PURE__ */ __name(() => {
      if (resolving) {
        resolveAgain = true;
        return;
      }
      resolving = true;
      guarded((async () => {
        try {
          do {
            resolveAgain = false;
            await resolveCollections();
            await rebuildIndex();
          } while (resolveAgain);
        } finally {
          resolving = false;
        }
      })());
    }, "reresolve");
    listen("reload", reresolve);
    const adoptLower = /* @__PURE__ */ __name((ev) => {
      const guid = ev.collectionGuid;
      if (!guid) return;
      const adopt = /* @__PURE__ */ __name((custom) => {
        if (!isHiddenData({ custom })) {
          plainGuids.add(guid);
          return;
        }
        const known = hiddenGuids.has(guid);
        hiddenGuids.add(guid);
        const lower = /* @__PURE__ */ __name((marker, winner) => custom[marker] === true && winner !== "" && cmpStr(guid, winner) < 0, "lower");
        if (!known || lower(DATA_MARKER, dataCol?.getGuid() ?? "") || lower(TICKETS_MARKER, ticketsGuid)) reresolve();
      }, "adopt");
      if (ev.json) adopt(ev.json.custom);
      else guarded((async () => {
        const c = (await data.getAllCollections()).find((x) => x.getGuid() === guid);
        if (c) adopt(c.getConfiguration()?.custom);
      })());
    }, "adoptLower");
    listen("collection.created", adoptLower, { collection: "*" });
    listen("collection.updated", adoptLower, { collection: "*" });
    const off = /* @__PURE__ */ __name(() => {
      for (const id of subIds) events.off?.(id);
    }, "off");
    embedsOk = await embedSelfCheck();
    if (!embedsOk) report(new Error("embeds are off on this device (Thymer changed the embed format); notes show links only."));
    return { state, tickets, lines, results, embeds, off };
  }
  __name(openStore, "openStore");

  // plugin.js
  var PASTE_DEBOUNCE_MS = 1500;
  var PANEL_ID = "jira-settings";
  var FLASH_MS = 8e3;
  var WARN_ICON = "alert-triangle";
  var DEFAULTS = (
    /** @type {Config} */
    { site: "", template: "%key% %summary% (%status%)", level: "minimal", targets: [], fields: DEFAULT_FIELDS }
  );
  function readFields(raw) {
    const seen = /* @__PURE__ */ new Set(["summary"]);
    const sets = (
      /** @type {LevelFieldSets} */
      { minimal: [], extended: [], complete: [] }
    );
    for (const l of LEVELS) {
      const level = (
        /** @type {Level} */
        l
      );
      const list = Array.isArray(raw?.[level]) ? raw[level] : DEFAULT_FIELDS[level];
      for (const f of list) {
        if (typeof f?.id !== "string" || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(f.id) || seen.has(f.id)) continue;
        seen.add(f.id);
        sets[level].push({ id: f.id, name: typeof f.name === "string" && f.name ? f.name : f.id });
      }
    }
    sets.minimal.unshift({ id: "summary", name: "Summary" });
    return sets;
  }
  __name(readFields, "readFields");
  function readConfig(conf) {
    const c = conf?.custom ?? {};
    return {
      site: typeof c.site === "string" ? c.site : DEFAULTS.site,
      template: typeof c.template === "string" && c.template ? c.template : DEFAULTS.template,
      level: (
        /** @type {Level} */
        LEVELS.includes(c.level) ? c.level : DEFAULTS.level
      ),
      fields: readFields(c.fields),
      targets: Array.isArray(c.targets) ? c.targets.filter((t) => t && typeof t.jql === "string").map(makeTarget) : DEFAULTS.targets
    };
  }
  __name(readConfig, "readConfig");
  function describe(err) {
    const raw = err && typeof err === "object" && "message" in err ? String(
      /** @type {any} */
      err.message
    ) : String(err);
    const safe = redact(raw, readAuth()?.token);
    if (err instanceof JiraError) {
      switch (err.kind) {
        case "auth":
          return "Jira: token rejected \u2014 open Jira settings and enter a new token.";
        case "forbidden":
          return `Jira: the gateway refused this request (403) \u2014 check the token's permissions. ${safe}`;
        case "missing":
          return "Jira: not found (404) \u2014 the ticket or cloud ID may be wrong.";
        case "bad-request":
          return `Jira: the request was rejected (400) \u2014 check the JQL and the site. ${safe}`;
        case "rate":
          return "Jira: rate limit reached \u2014 pausing before the next request.";
        case "server":
          return `Jira: gateway error \u2014 it will be retried later. ${safe}`;
        case "network":
          return "Jira: no connection to the Jira gateway \u2014 check the network and try again.";
        case "invalid-reply":
          return `Jira: the gateway sent an unexpected reply \u2014 try again later. ${safe}`;
        case "cloud-id":
          return "Jira: cloud ID lookup failed \u2014 open Jira settings and paste the cloud ID.";
      }
    }
    return `Jira: ${safe}`;
  }
  __name(describe, "describe");
  function rememberCloudId(auth, jira) {
    if (auth.cloudId || !jira.cloudId || readAuth()?.cloudId) return;
    try {
      replaceAuth(auth, { ...auth, cloudId: jira.cloudId });
    } catch {
    }
  }
  __name(rememberCloudId, "rememberCloudId");
  var Plugin = class extends AppPlugin {
    static {
      __name(this, "Plugin");
    }
    /** @type {Config} */
    cfg = DEFAULTS;
    /** @type {Session} */
    session = { issueCache: /* @__PURE__ */ new Map(), notFound: expiring(NOT_FOUND_TTL_MS), lastIssue: null, timeZone: null, authHalt: false, localCooldownUntil: 0, running: false };
    /** @type {Awaited<ReturnType<typeof openStore>> | null} */
    store = null;
    /** One pending Paste per line guid, reset by every keystroke event. @type {Map<string, ReturnType<typeof setTimeout>>} */
    pasteTimers = /* @__PURE__ */ new Map();
    /**
     * The one request pace for the whole plugin: every client built here — refresh rounds and
     * pastes alike — receives it, so concurrent traffic stays one request at a time, MIN_GAP_MS
     * apart (thymer-jira-o8i / S15; the queue itself is owned by src/jira.js connect).
     * @type {import("./src/jira.js").Pace}
     */
    pace = { at: -Infinity, tail: (
      /** @type {Promise<unknown>} */
      Promise.resolve()
    ) };
    /** @type {PluginStatusBarItem | null} */
    bar = null;
    /** The one pending shrink of the bar's label; a newer message restarts it, onUnload clears it. @type {ReturnType<typeof setTimeout> | undefined} */
    flashTimer;
    /** Set by onUnload, so a store that finishes opening after the unload removes its handlers at once instead of leaking them (thymer-jira-dcy). */
    unloaded = false;
    /** @type {Array<() => void>} */
    cleanup = [];
    /** The line the user last edited on this device, for the Embed command (kvl7.14): set only by the local-event handler in onLoad. @type {{ line: string, record: string } | null} */
    lastEdit = null;
    /** The open key list of the Embed command; PluginDropdown has only destroy(), so a new run and onUnload destroy it. @type {PluginDropdown | null} */
    dropdown = null;
    /** This plugin's handle on the shared "!name args" line commands (kvl7.18); set by onLoad. @type {ReturnType<typeof createLineCommands> | null} */
    lineCommands = null;
    onLoad() {
      this.cfg = readConfig(this.getConfiguration());
      const auth = readAuth();
      const mismatch = this.siteMismatch();
      if (mismatch && auth) try {
        writeAuth({ site: auth.site, token: auth.token });
      } catch {
      }
      this.bar = this.ui.addStatusBarItem({ label: "", icon: "ticket", tooltip: "Jira", onClick: /* @__PURE__ */ __name(() => this.dispatch(this.openSettings()), "onClick") });
      this.cleanup.push(() => this.bar?.remove());
      this.cleanup.push(() => clearTimeout(this.flashTimer));
      const idle = this.initialStatus();
      this.setStatus(idle.text, idle.ok ? "ok" : "problem");
      this.ui.registerCustomPanelType(PANEL_ID, (panel) => {
        this.dispatch(openSettings(this.owner(), panel, this.session));
      });
      this.dispatch(this.initStore());
      const hiddenCol = /* @__PURE__ */ __name((g) => Boolean(this.store?.lines.isHidden(g)), "hiddenCol");
      const isUserLine = /* @__PURE__ */ __name((ev) => Boolean(ev.source.isLocal && ev.lineItemGuid && !hiddenCol(ev.collectionGuid)), "isUserLine");
      const onPaste = /* @__PURE__ */ __name((ev) => {
        if (isUserLine(ev)) this.schedulePaste(
          /** @type {string} */
          ev.lineItemGuid
        );
      }, "onPaste");
      const track = /* @__PURE__ */ __name((ev) => {
        if (isUserLine(ev) && ev.recordGuid) this.lastEdit = { line: (
          /** @type {string} */
          ev.lineItemGuid
        ), record: ev.recordGuid };
      }, "track");
      const idCreated = this.events.on("lineitem.created", (ev) => {
        onPaste(ev);
        if (ev.type === "text") track(ev);
      }, { collection: "*" });
      const idUpdated = this.events.on("lineitem.updated", (ev) => {
        if (ev.hasSegments()) {
          onPaste(ev);
          track(ev);
        }
      }, { collection: "*" });
      const onPage = /* @__PURE__ */ __name(() => this.dispatch(this.checkPage()), "onPage");
      const idNav = this.events.on("panel.navigated", onPage);
      const idFocus = this.events.on("panel.focused", onPage);
      this.cleanup.push(() => {
        this.events.off(idCreated);
        this.events.off(idUpdated);
        this.events.off(idNav);
        this.events.off(idFocus);
      });
      const lineCommands = createLineCommands({
        events: this.events,
        ui: this.ui,
        data: this.data,
        plugin: this.getGuid(),
        workspace: this.getWorkspaceGuid(),
        // copies of one window's workspace share one handler; another workspace never joins it
        isHidden: hiddenCol,
        // The store's eligibility-checked write, with the caller's read of the line as `expected`: a copy outlives the plugin until off() runs, so it writes nothing after unload and never rejects.
        write: /* @__PURE__ */ __name(async (lineGuid, text, expected) => {
          if (this.unloaded) return false;
          try {
            return await this.store?.lines.write(lineGuid, text, expected) ?? false;
          } catch (e) {
            this.setStatus(describe(e));
            return false;
          }
        }, "write")
      });
      this.lineCommands = lineCommands;
      this.cleanup.push(() => lineCommands.off());
      if (!lineCommands.register({ name: "jira", description: "embed a Jira ticket", run: /* @__PURE__ */ __name((args, line) => this.unloaded ? void 0 : this.dispatch(this.jiraCommand(args, line.guid)), "run") })) this.setStatus("Jira: !jira could not be registered");
      if (!lineCommands.register({ name: "jira-jql", description: "list the tickets of a JQL query in this note", run: /* @__PURE__ */ __name((args, line) => this.unloaded ? void 0 : this.dispatch(this.jqlCommand(args, line)), "run") })) this.setStatus("Jira: !jira-jql could not be registered");
      const commands = [
        ["Jira: Refresh now", "refresh", () => this.dispatch(this.runRefresh(true))],
        // manual skips only the 10-minute age check
        ["Jira: Import JQL\u2026", "search", () => this.dispatch(this.openSettings())],
        // settings is where targets are added; the first import runs with the refresh cycle
        ["Jira: Settings", "settings", () => this.dispatch(this.openSettings())],
        ["Jira: Peek ticket", "eye", () => this.dispatch(this.peekTicket())],
        ["Jira: Embed ticket\u2026", "layout-cards", () => this.dispatch(this.openEmbedDropdown())],
        ["Jira: Clear token", "trash", () => {
          clearAuth();
          this.setStatus(CLEARED_MSG, "ok");
        }]
      ];
      for (const [label, icon, fn] of commands) {
        const cmd = this.ui.addCommandPaletteCommand({ label, icon, onSelected: fn });
        this.cleanup.push(() => cmd.remove());
      }
    }
    onUnload() {
      this.unloaded = true;
      for (const pending of this.pasteTimers.values()) clearTimeout(pending);
      this.pasteTimers.clear();
      const attempt = /* @__PURE__ */ __name((step) => {
        try {
          step();
        } catch {
        }
      }, "attempt");
      attempt(() => this.dropdown?.destroy());
      this.dropdown = null;
      for (const undo of this.cleanup.splice(0)) attempt(undo);
      this.bar = null;
    }
    /**
     * True when the stored token was saved for a different site than this device's config. Computed
     * live from readAuth() and cfg.site at every gate, never cached on the instance: a fixing Test
     * connection or Clear token opens the gate again without a reload (thymer-jira-60w / S6).
     */
    siteMismatch() {
      return siteMismatchOf(readAuth(), this.cfg.site);
    }
    /** @returns {{ text: string, ok: boolean }} the idle line before any refresh ran; only "ready" is no problem */
    initialStatus() {
      if (this.siteMismatch()) return { text: "Jira: the stored token belongs to a different site \u2014 open settings.", ok: false };
      return readAuth()?.token ? { text: "Jira: ready", ok: true } : { text: "Jira: needs token \u2014 open settings.", ok: false };
    }
    /**
     * The one writer of the status bar item. The message shows in full for FLASH_MS, then only the icon
     * stays; the full redacted text is the tooltip. The caller names the tone — the text is never parsed.
     * "keep" shows the label only: a standing warning keeps its icon and its reason.
     * @param {string} text @param {import("./src/device.js").StatusTone} [tone]
     */
    setStatus(text, tone = "problem") {
      const bar = this.bar;
      if (!bar) return;
      const safe = redact(text, readAuth()?.token);
      if (tone !== "keep") {
        bar.setTooltip(safe);
        bar.setIcon(tone === "ok" ? "ticket" : WARN_ICON);
      }
      bar.setLabel(safe);
      clearTimeout(this.flashTimer);
      this.flashTimer = setTimeout(() => {
        if (!this.unloaded) this.bar?.setLabel("");
      }, FLASH_MS);
    }
    /** One owner for every fire-and-forget dispatch: a rejection becomes a status line, never an unhandled promise (thymer-jira-nai). @param {Promise<unknown>} p */
    dispatch(p) {
      return p.catch((e) => this.setStatus(describe(e)));
    }
    /** The note open when settings was asked for; read before createPanel, whose new panel has only itself as active record. @type {string | null} */
    settingsNote = null;
    async openSettings() {
      this.settingsNote = this.ui.getActivePanel()?.getActiveRecord()?.guid ?? null;
      const panel = await this.ui.createPanel() ?? this.ui.getActivePanel();
      panel?.navigateToCustomType(PANEL_ID);
    }
    /**
     * The one owner of "which ticket does the open note show" for the ticket commands (kvl7.15, kvl7.14).
     * The keys are the link index's for the active note, plus the result region's when withRegion.
     * Exactly one distinct key gives { key, page }; anything else gives { status } for the bar.
     * @param {{ withRegion: boolean }} opts
     * @returns {Promise<{ key: string, page: string } | { status: string }>}
     */
    async keyOfActiveNote({ withRegion }) {
      const page = this.ui.getActivePanel()?.getActiveRecord()?.guid;
      if (!page) return { status: "Jira: no note is open." };
      const store = this.store;
      if (!store) return { status: "Jira: not ready yet \u2014 try again in a moment." };
      const keys = new Set(store.lines.index().filter((e) => e.page === page).map((e) => e.key));
      if (withRegion) {
        const held = await store.results.read(page);
        if (!held.gone) for (const k of held.keys) keys.add(k);
      }
      if (keys.size === 0) return { status: "Jira: no ticket on this note." };
      if (keys.size > 1) return { status: "Jira: this note shows several tickets \u2014 open one from its embed or link." };
      return { key: [...keys][0], page };
    }
    /** Opens the one ticket's hidden record in a split panel beside the note; the note's own panel stays on the note. */
    async peekTicket() {
      const r = await this.keyOfActiveNote({ withRegion: true });
      if ("status" in r) return this.setStatus(r.status);
      const guid = this.store?.tickets.guidOf(r.key);
      if (!guid) return this.setStatus(`Jira: no ticket record yet for ${r.key}`);
      const panel = await this.ui.createPanel({ afterPanel: this.ui.getActivePanel() ?? void 0 });
      if (!panel) return this.setStatus("Jira: could not open a panel.");
      panel.navigateTo({ type: "edit_panel", rootId: guid, subId: null, workspaceGuid: this.getWorkspaceGuid() });
    }
    /**
     * The command Jira: Embed ticket… (kvl7.14): a list of the known keys at the line the user last
     * edited in the active note. A key not stored yet goes in through the line command !jira KEY,
     * because the SDK gives a dropdown no read of its search text.
     */
    async openEmbedDropdown() {
      const store = this.store;
      if (!store) return this.setStatus("Jira: not ready yet \u2014 try again in a moment.");
      const note = this.ui.getActivePanel()?.getActiveRecord()?.guid;
      const edit = this.lastEdit;
      const segs = edit && note && edit.record === note ? await store.lines.readSegments(edit.line) : null;
      if (!edit || !segs) return this.setStatus("Jira: type in the note first, then run Embed ticket again.", "keep");
      const anchor = this.ui.getActivePanel()?.getElement();
      if (!anchor) return this.setStatus("Jira: no open note to attach the ticket list to.", "keep");
      const place = segs.every((s) => s.type === "text" && !String(s.text ?? "").trim()) ? { fill: edit.line } : { after: edit.line };
      const here = await this.keyOfActiveNote({ withRegion: false });
      const keys = "key" in here ? [here.key] : [];
      for (const r of await store.tickets.rows()) if (!keys.includes(r.key)) keys.push(r.key);
      if (!keys.length) return this.setStatus("Jira: no ticket is known yet \u2014 paste a Jira link or key into a note first.", "keep");
      const options = keys.map((key) => {
        const name = recordName(this.data, store.tickets.guidOf(key) ?? "");
        return { label: name && name !== key ? `${key} ${name}` : key, onSelected: /* @__PURE__ */ __name(() => {
          this.closeDropdown();
          this.dispatch(this.embedTicket(key, place));
        }, "onSelected") };
      });
      this.closeDropdown();
      this.dropdown = this.ui.createDropdown({ attachedTo: anchor, options });
    }
    closeDropdown() {
      this.dropdown?.destroy();
      this.dropdown = null;
    }
    /**
     * The line command !jira KEY [minimal|extended|complete] (kvl7.18): KEY alone embeds at the default
     * level, KEY and a level (or any prefix of it, such as e) pin that level. Any other shape gives one
     * status line and no write; the embed itself is embedTicket, which owns every gate.
     * @param {string} args @param {string} lineGuid
     */
    async jiraCommand(args, lineGuid) {
      const [key, level, ...extra] = args.split(/\s+/).filter(Boolean);
      const full = levelFromWord(level);
      if (!isIssueKey(key) || extra.length || level !== void 0 && !full) return this.setStatus("Jira: use !jira KEY [minimal|extended|complete] (or m, e, c)", "keep");
      return this.embedTicket(
        key,
        { fill: lineGuid },
        /** @type {Level | undefined} */
        full
      );
    }
    /**
     * The argument parser of the query line command !jira-jql (kvl7.24): a first word
     * that is a query level or a prefix of one (e, c, m, d) is the level, the rest is the JQL; a
     * trailing word is always JQL. Null when no JQL remains.
     * @param {string} args @returns {{ level: QueryLevel, jql: string } | null}
     */
    parseQueryArgs(args) {
      const text = args.trim();
      const first = text.split(/\s+/, 1)[0];
      const level = levelFromWord(first, QUERY_LEVELS);
      const jql = level ? text.slice(first.length).trim() : text;
      return jql ? { level: (
        /** @type {QueryLevel} */
        level ?? "default"
      ), jql } : null;
    }
    /**
     * The line command !jira-jql [level] <JQL> (kvl7.24): the line becomes one code segment, so it never fires
     * again and Paste never converts it, and the note's query becomes its target.
     * @param {string} args @param {PluginLineItem} line
     */
    async jqlCommand(args, line) {
      const store = this.store;
      if (!store) return this.setStatus("Jira: not ready yet \u2014 try again in a moment.");
      const note = line.record?.guid;
      if (!note || !await store.lines.eligibleForPaste(line.guid)) return this.setStatus("Jira: this line belongs to the plugin; type in a line of your own.", "keep");
      const query = this.parseQueryArgs(args);
      if (!query) return this.setStatus("Jira: use !jira-jql [level] <JQL>", "keep");
      const seen = await store.lines.readSegments(line.guid);
      const code = `jira-jql ${args}`;
      if (!seen || !await store.lines.replaceSegments(line.guid, [{ type: "code", text: code }], seen)) return this.setStatus("Jira: the line changed meanwhile; run the command again.");
      let saved = false;
      try {
        saved = await this.setNoteQuery(note, query);
      } finally {
        if (!saved) {
          const now = await store.lines.readSegments(line.guid).catch(() => null);
          if (now?.length === 1 && now[0]?.type === "code" && now[0]?.text === code) await store.lines.replaceSegments(line.guid, seen, now).catch(() => false);
        }
      }
    }
    /**
     * The one writer of note-line queries (kvl7.24): the note's target takes the query (its id stays), or a
     * new target is added; one query per note. The config save reloads every device, and a round starts from checkPage.
     * @param {string} note @param {{ jql: string, level: QueryLevel }} query @returns {Promise<boolean>}
     */
    async setNoteQuery(note, { jql, level }) {
      const targets = this.cfg.targets.map((t) => ({ ...t }));
      const at = targets.findIndex((t) => t.note === note);
      if (at >= 0) targets[at] = { ...targets[at], jql, level };
      else targets.push({ id: crypto.randomUUID(), jql, level, note });
      if (!await this.saveSettings({ ...this.cfg, targets })) {
        this.setStatus("Jira: the query could not be saved.");
        return false;
      }
      if (at >= 0) this.setStatus("Jira: this note's query was replaced.", "ok");
      return true;
    }
    /**
     * The one owner of "a note's results go with its query" (kvl7.24, F24-1), run by saveSettings before the save for
     * Settings Save and setNoteQuery alike: every note of `prev` whose query (jql, level) is not among `next`
     * unchanged — removed, replaced or re-noted — gets its result region emptied. After the save no round writes
     * a removed or left note again, so nothing else would. A store that is not open refuses the save.
     * @param {Target[]} prev @param {Target[]} next
     */
    async clearDroppedRegions(prev, next) {
      const same = /* @__PURE__ */ __name((a, b) => a.note === b.note && a.jql === b.jql && a.level === b.level, "same");
      const notes = new Set(prev.filter((t) => t.note && !next.some((n) => same(n, t))).map((t) => t.note));
      if (!notes.size) return;
      if (!this.store) await this.initStore();
      const store = this.store;
      if (!store) throw new Error("the result notes could not be cleared: the plugin store is not open");
      for (const note of notes) await store.results.write(note, []);
    }
    /** The targets the shared config holds now, read live. @returns {Target[]} */
    storedTargets() {
      return readConfig(this.getConfiguration()).targets;
    }
    /**
     * The one owner of "write this ticket's link line and live embed here", for the palette command
     * and the line command !jira KEY (kvl7.18). `place` is the empty line to fill or the line to write
     * below. `level` is one of LEVELS or undefined (the default level, no pin).
     * @param {string} key @param {{ fill: string } | { after: string }} place @param {Level} [level]
     */
    async embedTicket(key, place, level) {
      const store = this.store;
      if (!store) return this.setStatus("Jira: not ready yet \u2014 try again in a moment.");
      const levelUsed = level ?? resolveLevel({ level: "default" }, this.cfg);
      if (!isIssueKey(key)) return this.setStatus(`Jira: ${key} is not an issue key.`, "keep");
      const site = normalizeSite(this.cfg.site);
      if (!site) return this.setStatus("Jira: set the Jira site in settings first.");
      const at = "fill" in place ? place.fill : place.after;
      if (!await store.lines.eligibleForPaste(at)) return this.setStatus("Jira: this line belongs to the plugin; type in a line of your own.", "keep");
      let made = null;
      let held = false;
      try {
        let guid = store.tickets.guidOf(key);
        const row = guid ? (await store.tickets.rows()).find((r) => r.key === key) : void 0;
        const needTitle = !this.session.issueCache.get(key)?.fields;
        if (!guid || needTitle || level && stale(row, level, this.cfg.fields)) {
          if (this.session.running) return this.setStatus("Jira: a refresh is already running.", "keep");
          const auth = readAuth();
          if (!auth || !gatesOpen({ now: Date.now(), hasToken: Boolean(auth.token), siteMismatch: this.siteMismatch(), authHalt: this.session.authHalt, localCooldownUntil: this.session.localCooldownUntil })) return this.setStatus("Jira: cannot reach Jira now \u2014 check the token and the site in Jira settings.");
          this.session.running = true;
          held = true;
          const stillCurrent = /* @__PURE__ */ __name(() => readAuth()?.token === auth.token, "stillCurrent");
          const jira = await this.owner().buildJira({ site: auth.site, token: auth.token, cloudId: auth.cloudId, cancelled: this.cancelSignal(auth) });
          rememberCloudId(auth, jira);
          const res = (
            /** @type {any} */
            await upsertNow({ jira, store, config: this.cfg, session: this.session, now: Date.now }, [key], levelUsed)
          );
          if (!(res.fetched instanceof Map)) {
            const last = res.errors?.length ? res.errors[res.errors.length - 1] : null;
            if (res.halted === "auth" && stillCurrent()) this.session.authHalt = true;
            return isCancelled(last) ? void 0 : this.setStatus(last ? describe(last) : `Jira: could not fetch ${key}.`);
          }
          if (!res.fetched.has(key) || res.failed.has(key)) return this.setStatus(`Jira: could not fetch and store ${key}.`);
          guid = store.tickets.guidOf(key);
          if (!guid) return this.setStatus(`Jira: no ticket record yet for ${key}`);
        }
        const title = linkTitle(this.session.issueCache.get(key), this.cfg.template);
        const segments = resultSegments({ title, url: browseUrl(site, key) });
        let handle2 = null;
        let lineGuid = at;
        if ("fill" in place) {
          const fresh = await store.lines.readSegments(place.fill);
          if (!fresh || !await store.lines.replaceSegments(place.fill, segments, fresh)) return this.setStatus("Jira: the line changed meanwhile; run Embed ticket again.");
        } else {
          handle2 = await store.lines.insertAfter(place.after, segments);
          if (!handle2) return this.setStatus("Jira: the link line could not be written.");
          lineGuid = handle2.guid;
        }
        if (!await store.lines.add(lineGuid, key, title, level)) return this.setStatus("Jira: link written but not indexed; re-index the note.");
        made = { lineGuid, handle: handle2, guid };
      } finally {
        if (held) this.session.running = false;
      }
      if (showsCard(levelUsed)) {
        if (store.embeds.ok()) await store.embeds.ensure(made.lineGuid, made.guid, void 0, made.handle ?? void 0);
        else this.setStatus("Jira: embeds are off on this device; link written.");
      } else if ("fill" in place) await store.embeds.ensure(made.lineGuid, null);
      const note = this.ui.getActivePanel()?.getActiveRecord()?.guid ?? this.lastEdit?.record;
      if (note) this.lastEdit = { line: made.lineGuid, record: note };
    }
    /** @type {Promise<void> | null} */
    opening = null;
    /** Opens the store one call at a time: a Refresh now during the load's open waits for it instead of opening a second (e2d). */
    initStore() {
      return this.opening ??= this.openOnce().finally(() => {
        this.opening = null;
      });
    }
    /** Opens the store; its listeners keep the link index current. Failures surface on the status bar. */
    async openOnce() {
      try {
        const store = await openStore(this.data, this.events, { getSite: /* @__PURE__ */ __name(() => normalizeSite(this.cfg.site), "getSite"), onError: /* @__PURE__ */ __name((e) => this.setStatus(describe(e)), "onError") });
        if (this.unloaded) {
          store.off();
          return;
        }
        this.store = store;
        this.cleanup.push(store.off);
        this.dispatch(this.checkPage());
      } catch (e) {
        this.setStatus(describe(e));
      }
    }
    /**
     * G5 item 1: a round starts only while Jira data is on screen — the link index lists the
     * active record, or the active record is a target's result note. Any other page sends nothing.
     */
    async checkPage() {
      const store = this.store;
      if (!store) return;
      const panel = this.ui.getActivePanel();
      if (!panel) return;
      const rec = panel.getActiveRecord();
      const holdsJiraData = Boolean(rec && (store.lines.index().some((e) => e.page === rec.guid) || this.cfg.targets.some((t) => t.note && t.note === rec.guid)));
      if (!holdsJiraData) return;
      await this.runRefresh(false);
    }
    /**
     * One round over the whole workspace (G5 item 2), guarded by `session.running`. Manual runs
     * skip only the age check; every other gate still applies.
     * @param {boolean} manual
     */
    async runRefresh(manual) {
      if (!this.store && manual) await this.initStore();
      const store = this.store;
      if (!store) return;
      const auth = readAuth();
      const round = manual ? null : await store.state.getRound();
      const blocked = blockedBy({ now: Date.now(), round, running: this.session.running, authHalt: this.session.authHalt, hasToken: Boolean(auth?.token), siteMismatch: this.siteMismatch(), localCooldownUntil: this.session.localCooldownUntil });
      if (blocked) {
        if (manual) this.setStatus(this.blockedLine(blocked), blocked === "running" ? "keep" : "problem");
        return;
      }
      if (!auth) return;
      this.session.running = true;
      const stillCurrent = /* @__PURE__ */ __name(() => readAuth()?.token === auth.token, "stillCurrent");
      try {
        this.setStatus("Jira: refreshing\u2026", "keep");
        const jira = await this.owner().buildJira({ site: auth.site, token: auth.token, cloudId: auth.cloudId, cancelled: this.cancelSignal(auth) });
        rememberCloudId(auth, jira);
        const reconciled = await store.state.getReconciled();
        const nowMs = Date.now();
        const res = await refresh({ jira, store, config: this.cfg, session: this.session, now: Date.now, reconcile: Boolean(reconciled && nowMs - reconciled >= 864e5) });
        if (res.halted === "auth" && stillCurrent()) this.session.authHalt = true;
        const last = res.errors?.length ? res.errors[res.errors.length - 1] : null;
        if (!isCancelled(last)) this.setStatus(last ? describe(last) : `Jira: refreshed at ${new Date(nowMs).toLocaleTimeString()}`, last ? "problem" : "ok");
      } catch (e) {
        if (e instanceof JiraError && e.kind === "auth") {
          if (stillCurrent()) this.session.authHalt = true;
        } else if (e instanceof JiraError && !isCancelled(e)) {
          coolDown(this.session, Date.now() + cooldownMs(e));
        }
        if (!isCancelled(e)) this.setStatus(describe(e));
      } finally {
        this.session.running = false;
      }
    }
    /** The status line for a manual refresh that blockedBy() kept from starting. @param {NonNullable<ReturnType<typeof blockedBy>>} why */
    blockedLine(why) {
      switch (why) {
        case "auth-halt":
          return "Jira: token rejected \u2014 open Jira settings and enter a new token.";
        case "cooldown":
          return `Jira: paused after a gateway error until ${new Date(this.session.localCooldownUntil).toLocaleTimeString()}.`;
        case "running":
          return "Jira: a refresh is already running.";
        default:
          return this.initialStatus().text;
      }
    }
    /**
     * A cleared or replaced token, a new site or cloud ID, or an unload stops a client before its next
     * request (F-d359c20615 / F-ffcc3f16a2). The identity rule is device.js's identityChanged; an
     * auth without a cloud ID compares site and token only, so storing the looked-up ID does not
     * cancel (thymer-jira-by7.7). @param {import("./src/device.js").Auth} auth
     */
    cancelSignal(auth) {
      return () => this.unloaded || identityChanged(readAuth(), normalizeSite(auth.site), auth.token, auth.cloudId);
    }
    /** The one owner of the paste timer set: drops any pending timer for the line, then arms a new one. @param {string} lineGuid @param {number} restarts */
    armPaste(lineGuid, restarts) {
      const pending = this.pasteTimers.get(lineGuid);
      if (pending) clearTimeout(pending);
      this.pasteTimers.set(lineGuid, setTimeout(() => {
        this.pasteTimers.delete(lineGuid);
        this.dispatch(runPaste(this.pasteDeps(), lineGuid, restarts));
      }, PASTE_DEBOUNCE_MS));
    }
    /** Restarts the idle wait for one line; every keystroke event pushes the conversion back. @param {string} lineGuid */
    schedulePaste(lineGuid) {
      this.armPaste(lineGuid, 0);
    }
    /**
     * The collaborators src/paste.js runs with (thymer-jira-4mg). Everything that can change
     * between runs is a function read at gate time; the restart schedule keeps its timers in
     * pasteTimers so onUnload drains them like any other entry (thymer-jira-2on).
     * @returns {import("./src/paste.js").PasteDeps}
     */
    pasteDeps() {
      return {
        store: /* @__PURE__ */ __name(() => this.store, "store"),
        auth: /* @__PURE__ */ __name(() => readAuth(), "auth"),
        cfg: /* @__PURE__ */ __name(() => this.cfg, "cfg"),
        session: this.session,
        connect: /* @__PURE__ */ __name(async (a) => {
          const c = await connect({ site: a.site, token: a.token, cloudId: a.cloudId, pace: this.pace, cancelled: this.cancelSignal(a) });
          rememberCloudId(a, c);
          return c;
        }, "connect"),
        // fetch defaults to globalThis.fetch inside jira.js (thymer-jira-rv0)
        setStatus: /* @__PURE__ */ __name((text) => this.setStatus(text), "setStatus"),
        // paste messages are all problems or hints of their own: no tone
        describe,
        schedule: /* @__PURE__ */ __name((lineGuid, restarts) => {
          if (this.unloaded || this.pasteTimers.has(lineGuid)) return;
          this.armPaste(lineGuid, restarts);
        }, "schedule"),
        siteMismatch: /* @__PURE__ */ __name(() => this.siteMismatch(), "siteMismatch"),
        // a function, not the value at wiring time — the gate reads it live on every run (60w)
        claimsLine: /* @__PURE__ */ __name((segments) => this.lineCommands?.claimsLine(segments) ?? false, "claimsLine")
      };
    }
    /** The members src/settings.js uses; `describe` and the client factory keep fetch out of it. */
    owner() {
      return {
        cfg: /* @__PURE__ */ __name(() => this.cfg, "cfg"),
        buildJira: /* @__PURE__ */ __name((a) => connect({ site: a.site, token: a.token, cloudId: a.cloudId, pace: this.pace, cancelled: a.cancelled }), "buildJira"),
        // forwards the optional stop signal; settings passes none (Test connection runs on a typed token before writeAuth). fetch defaults to globalThis.fetch inside jira.js (thymer-jira-rv0)
        saveSettings: /* @__PURE__ */ __name((next) => this.saveSettings(next), "saveSettings"),
        storedTargets: /* @__PURE__ */ __name(() => this.storedTargets(), "storedTargets"),
        openNote: /* @__PURE__ */ __name(() => this.settingsNote, "openNote"),
        noteName: /* @__PURE__ */ __name((guid) => recordName(this.data, guid), "noteName"),
        describe,
        setStatus: /* @__PURE__ */ __name((text, tone) => this.setStatus(text, tone), "setStatus")
      };
    }
    /** Persists the shared config, after the result regions of dropped queries are cleared; Thymer reloads every device when it changes. @param {Config} next */
    async saveSettings(next) {
      const me = this.data.getPluginByGuid(this.getGuid());
      if (!me) return false;
      await this.clearDroppedRegions(this.storedTargets(), next.targets);
      const conf = this.getConfiguration();
      return await me.saveConfiguration({ ...conf, custom: { ...conf.custom ?? {}, site: next.site, template: next.template, level: next.level, targets: next.targets, fields: next.fields } }) !== false;
    }
  };
  return __toCommonJS(plugin_exports);
})();
