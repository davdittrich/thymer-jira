// @ts-check
// The live release gate's redaction check, run on a temp copy with a stub gateway client: no .env,
// no network (thymer-jira-22s.14).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STUB = `
export class JiraError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}
export async function connect({ token }) {
  const fail = () => { throw new JiraError("auth", "GET myself: HTTP 401 for " + token); };
  return { me: async () => fail(), search: async function* () { fail(); } };
}
`;

test("the gate fails on a message that carries a token, and never prints the real one", { timeout: 5000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "live-gate-"));
  try {
    for (const sub of ["scripts", "src", "probes"]) mkdirSync(join(dir, sub));
    for (const file of ["scripts/live-gate.mjs", "src/issue.js", "probes/page.mjs"]) copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(dir, file));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    writeFileSync(join(dir, "src", "jira.js"), STUB);
    const token = "fake-real-token-0123456789";
    const run = spawnSync(process.execPath, [join(dir, "scripts", "live-gate.mjs")], { encoding: "utf8", env: { PATH: process.env.PATH, JIRA_SITE: "example.atlassian.net", JIRA_TOKEN: token } });
    assert.ok(!run.stdout.includes(token), "the real token was printed");
    assert.match(run.stdout, /FAIL bad token 401 — the 401 message carries the canary/);
    assert.match(run.stdout, /FAIL redaction sweep — an error message carries the token/);
    assert.equal(run.status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
