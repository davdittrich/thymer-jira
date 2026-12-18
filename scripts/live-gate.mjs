#!/usr/bin/env node
// The live release gate (design File 22): exercises the real Jira Cloud gateway through
// src/jira.js — me(), a paged search, and the bad-token path — and prints pass or fail per
// step. It sends reads only, and never prints the site credentials.
// Usage: node scripts/live-gate.mjs [--site HOST] (JIRA_SITE and a token — ATLASSIAN_TOKEN, else
// JIRA_TOKEN — come from the environment or .env; JIRA_CLOUD_ID skips the lookup. An ATLASSIAN_TOKEN
// in .env beats a shell JIRA_TOKEN.)

import path from "node:path";
import { fileURLToPath } from "node:url";
import { tokenOf } from "../probes/page.mjs";
import { connect, JiraError } from "../src/jira.js";
import { withUpdatedFilter, formatJqlTime, normalizeSite, redact } from "../src/issue.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// .env is a fallback only: process.loadEnvFile never overwrites an existing variable (verified on this node),
// so the environment keeps winning as before, and a missing .env stays optional.
try { process.loadEnvFile(path.join(ROOT, ".env")); } catch { /* the environment alone may carry everything */ }
const env = process.env;
const siteArg = process.argv.includes("--site") ? process.argv[process.argv.indexOf("--site") + 1] : undefined;
const site = siteArg ?? env.JIRA_SITE;
const token = tokenOf(env);
if (!site || !token) {
  console.error("live-gate needs JIRA_SITE and a token (ATLASSIAN_TOKEN or JIRA_TOKEN) in the environment or .env");
  process.exit(2);
}

// A failed lookup can carry the tenant's host in its message (src/jira.js builds "GET https://<host>/...").
// Printed output swaps that host for <site> and redacts the token before it is sliced.
const siteHost = normalizeSite(site);
const maskSite = (message) => (siteHost ? String(message).split(siteHost).join("<site>") : String(message));

/** Every error message this run produces, raw, swept for token leakage at the end. */
const seenMessages = [];
/** @type {Array<{ name: string, pass: boolean, detail: string }>} */
const results = [];

async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, pass: true, detail: detail ?? "" });
    console.log(`PASS ${name} (${Math.round((Date.now() - started) / 1000)} s)${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    seenMessages.push(raw);
    const message = redact(maskSite(raw), token);
    results.push({ name, pass: false, detail: message.slice(0, 200) });
    console.log(`FAIL ${name} — ${message.slice(0, 200)}`);
  }
}

const assert = (ok, what) => {
  if (!ok) throw new Error(what);
};

// 1. me(): the Bearer identity behind the token.
await step("me", async () => {
  const jira = await connect({ site, token, cloudId: env.JIRA_CLOUD_ID || undefined });
  const me = await jira.me();
  assert(me && typeof me.accountId === "string" && me.accountId, "the reply has no accountId");
  return `account ok, timeZone ${me.timeZone ?? "(none)"}`;
});

// 2. A paged search: the first JQL of the candidates that matches more than one page.
await step("search pages", async () => {
  const jira = await connect({ site, token, cloudId: env.JIRA_CLOUD_ID || undefined });
  const since = formatJqlTime(0, "UTC"); // epoch: a restriction without a boundary (P0.3)
  const candidates = (env.JIRA_TEST_PROJECTS ?? "DEMOPL,DEMO,DEMOFR,DEMAL,DMO").split(",");
  for (const project of candidates) {
    const jql = withUpdatedFilter(`project = ${project.trim()}`, since);
    let count = 0;
    for await (const _issue of jira.search(jql, ["key"])) {
      count += 1;
      if (count > 500) break; // enough to prove paging without hammering the gateway
    }
    if (count > 100) return `${project.trim()}: ${count} issues across multiple nextPageToken pages`;
  }
  throw new Error(`no candidate project matched more than one page of 100 (tried ${candidates.join(", ")}); set JIRA_TEST_PROJECTS`);
});

// 3. A bad token is a clean 401 with the message redacted.
await step("bad token 401", async () => {
  const bad = "live-gate-canary-not-a-real-token";
  const jira = await connect({ site, token: bad, cloudId: env.JIRA_CLOUD_ID || undefined });
  let kind = "";
  try {
    await jira.me();
  } catch (e) {
    if (!(e instanceof JiraError)) throw e;
    kind = e.kind;
    seenMessages.push(e.message);
    assert(!e.message.includes(bad), "the 401 message carries the canary");
  }
  assert(kind === "auth", `expected kind auth, got ${kind || "(no error)"}`);
  return "401 maps to kind auth";
});

// 4. Zero token leakage: no message this run produced contains the real token.
await step("redaction sweep", () => {
  for (const message of seenMessages) assert(!message.includes(token), "an error message carries the token");
  return `${seenMessages.length} error messages checked, none carries the token`;
});

const failed = results.filter((r) => !r.pass);
console.log(failed.length ? `\nFAILED: ${failed.map((r) => r.name).join(", ")}` : "\nall live-gate steps pass (reads only)");
process.exit(failed.length ? 1 : 0);
