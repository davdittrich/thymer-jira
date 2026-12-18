// @ts-check
// Rules the CDP runners and the live gate share. ORIGIN is the only page that may receive credentials.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The workspace is personal, so its address and guids live in .env (see .env.example), never in a tracked file.
// Read once at import: a set variable wins over the file, and a missing file or key leaves "" (requireThymerIds refuses).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

/** The workspace origin: the only page that may receive credentials. */
export const ORIGIN = process.env.THYMER_ORIGIN ?? "";
/** The workspace guid. */
export const WS_GUID = process.env.THYMER_WS_GUID ?? "";
/** The guid of the installed plugin the runners replace as the hot-reload host. */
export const HOST_GUID = process.env.THYMER_HOST_GUID ?? "";

/**
 * The three workspace ids, or the missing key names on stderr and exit 2. A runner calls it before any CDP connection.
 * @param {Record<string, string | undefined>} [env] @param {(code: number) => never} [exit] @param {(msg: string) => void} [err]
 */
export function requireThymerIds(env = { THYMER_ORIGIN: ORIGIN, THYMER_WS_GUID: WS_GUID, THYMER_HOST_GUID: HOST_GUID }, exit = process.exit, err = console.error) {
  const missing = ["THYMER_ORIGIN", "THYMER_WS_GUID", "THYMER_HOST_GUID"].filter((k) => !env[k]);
  if (missing.length) {
    err(`.env needs ${missing.join(", ")} (see .env.example)`);
    return exit(2);
  }
  return { origin: String(env.THYMER_ORIGIN), wsGuid: String(env.THYMER_WS_GUID), hostGuid: String(env.THYMER_HOST_GUID) };
}

/** The one token pick: ATLASSIAN_TOKEN first, else JIRA_TOKEN. @param {Record<string, string | undefined>} env */
export const tokenOf = (env) => env.ATLASSIAN_TOKEN ?? env.JIRA_TOKEN;

/**
 * The runners' .env: the file wins over a stray shell variable, so the keys are deleted before the load
 * (a missing .env still throws). Site and token are always required; `also` adds "cloudId" and/or "testKey".
 * @param {string} root @param {...("cloudId" | "testKey")} also
 */
export function probeEnv(root, ...also) {
  for (const key of ["JIRA_SITE", "JIRA_TOKEN", "ATLASSIAN_TOKEN", "JIRA_CLOUD_ID", "JIRA_TEST_KEY"]) delete process.env[key];
  process.loadEnvFile(join(root, ".env"));
  const env = process.env;
  const out = { site: env.JIRA_SITE, token: tokenOf(env), cloudId: env.JIRA_CLOUD_ID || undefined, testKey: env.JIRA_TEST_KEY };
  const missing = [];
  if (!out.site) missing.push("JIRA_SITE");
  if (!out.token) missing.push("a token (ATLASSIAN_TOKEN or JIRA_TOKEN)");
  if (also.includes("cloudId") && !out.cloudId) missing.push("JIRA_CLOUD_ID");
  if (also.includes("testKey") && !out.testKey) missing.push("JIRA_TEST_KEY");
  return { ...out, missing };
}

/**
 * The first CDP page target on `origin`; `match` (a regex source) only narrows. An empty origin selects nothing.
 * @template {{ type: string, url: string }} T @param {T[]} targets @param {string} [match] @param {string} [origin] @returns {T | undefined}
 */
export function thymerPage(targets, match, origin = ORIGIN) {
  const re = match ? new RegExp(match) : null;
  return targets.find((t) => t.type === "page" && URL.canParse(t.url) && new URL(t.url).origin === origin && (!re || re.test(t.url)));
}

/**
 * The Thymer page client, or the --remote-debugging-port hint and exit 2. CDP() rejects (never resolves falsy)
 * on a closed port and when thymerPage finds no page; only the error code or name is printed, since the text
 * can carry a webSocketDebuggerUrl and a bad --url-match must not read as a port problem.
 * @param {(opts: { port: number, target: (targets: any[]) => any }) => Promise<any>} cdp @param {{ port: number, match?: string, platform?: string }} opts
 * @param {(code: number) => never} [exit]
 */
export async function connect(cdp, { port, match, platform }, exit = process.exit) {
  try {
    return await cdp({ port, target: (t) => thymerPage(t, match) });
  } catch (/** @type {any} */ e) {
    console.error(`no Thymer page on ${ORIGIN} at port ${port}; start Thymer${platform ? ` ${platform}` : ""} with --remote-debugging-port=${port} and open the workspace (${e.code ?? e.name})`);
    return exit(2);
  }
}

/** The localStorage keys a run overwrites. */
const STATE_KEYS = ["davdittrich.jira.auth", "hotreload-enabled", "hotreload-code", "hotreload-config", "hotreload-css"];

/**
 * What a run found, kept in Node memory only and never logged (it holds the token).
 * @param {(expression: string) => Promise<any>} ev evaluates in the page, throwing on a page exception
 * @returns {Promise<Array<[string, string | null]>>}
 */
export const snapshot = (ev) => ev(`${JSON.stringify(STATE_KEYS)}.map((k) => [k, localStorage.getItem(k)])`);

/** Sets each saved value and removes each key that was absent. @param {(expression: string) => Promise<any>} ev @param {Array<[string, string | null]>} found */
export const restore = (ev, found) => ev(`${JSON.stringify(found)}.forEach(([k, v]) => v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v))`);

/**
 * The commit a run tests, -dirty when a path a pass row certifies differs from it, untracked files
 * included. scripts/gate-paths is the one list, and this is check-complete.sh's status test (by7.35, by7.36).
 * @param {string} [root] @returns {string}
 */
export function revision(root = fileURLToPath(new URL("..", import.meta.url))) {
  const paths = readFileSync(new URL("../scripts/gate-paths", import.meta.url), "utf8").split("\n").filter(Boolean);
  const head = execFileSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
  const status = execFileSync("git", ["-C", root, "status", "--porcelain", "--", ...paths], { encoding: "utf8" });
  return status === "" ? head : `${head}-dirty`;
}

const CUJ_HEADING = "## CUJ verification";

/**
 * docs/probe-results.md with `line` as the CUJ table row of `name` on `platform`: replaced in place,
 * else added after the table's last row, never at the end of the file (thymer-jira-22s.20).
 * @param {string} doc @param {string} name @param {string} platform @param {string} line @returns {string}
 */
export function recordRow(doc, name, platform, line) {
  if (!doc.includes(CUJ_HEADING)) doc += `\n${CUJ_HEADING} (task 7)\n\nAutonomous CDP runs of probes/run-cuj.mjs against the live workspace and gateway. Mobile: CUJ 1-3 by hand per the design; no autonomous client available.\n\n| CUJ | Client | Status | Date | Observed |\n| --- | --- | --- | --- | --- |\n`;
  const rows = doc.split("\n");
  const found = rows.findIndex((l) => l.startsWith(`| ${name} | ${platform} |`));
  if (found >= 0) rows[found] = line;
  else {
    const heading = rows.findIndex((l) => l.startsWith(CUJ_HEADING));
    const next = rows.findIndex((l, i) => i > heading && l.startsWith("## "));
    let last = rows.findIndex((l, i) => i > heading && (next < 0 || i < next) && l.startsWith("| --- |"));
    if (last < 0) throw new Error("the CUJ section has no table");
    while (rows[last + 1]?.startsWith("|")) last++;
    rows.splice(last + 1, 0, line);
  }
  return rows.join("\n");
}

/**
 * The dist bundle with the harness-owned collection markers. The installed plugin keeps jira_data/jira_tickets,
 * so a run that shared them would count and trash the owner's data. Each literal must occur once (the constants
 * in src/store.js): a renamed constant fails the run instead of sharing the real markers.
 * @param {string} src
 */
export function harnessBundle(src) {
  let out = src;
  for (const [real, own] of [["jira_data", "jira_cuj_data"], ["jira_tickets", "jira_cuj_tickets"]]) {
    const lit = `"${real}"`;
    const n = out.split(lit).length - 1;
    if (n !== 1) throw new Error(`dist/plugin.js holds ${n} ${lit} literals, expected 1`);
    out = out.replace(lit, `"${own}"`);
  }
  return out;
}
