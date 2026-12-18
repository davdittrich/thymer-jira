// @ts-check
// Runs scripts/check-complete.sh in a throwaway git repo with stubbed npm and node: nothing live is touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { revision } from "../probes/page.mjs";

// Spawns bash and git many times, so it needs more than the suite's 500 ms per test.
test("the release gate accepts only pass rows observed on the current code (by7.24)", { timeout: 9_000 }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  const write = (/** @type {string} */ file, /** @type {string} */ text) => writeFileSync(path.join(dir, file), text);
  const commit = () => { git("add", "docs", "src", "scripts"); git("commit", "-qm", "c"); return git("rev-parse", "--short=12", "HEAD"); };
  const rows = (/** @type {string} */ date) => ["web", "desktop"].flatMap((platform) => [
    ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `| P0.${n} probe | ${platform} | pass | ${date} | seen |`),
    ...[1, 2, 3, 4, 5, 6, 7].map((n) => `| CUJ${n} | ${platform} | pass | ${date} | seen |`),
  ]).join("\n") + "\n";
  const gate = () => spawnSync("bash", [path.join(dir, "scripts/check-complete.sh")], { encoding: "utf8", env, timeout: 6_000 }).status;

  for (const sub of ["bin", "docs", "src", "scripts"]) mkdirSync(path.join(dir, sub));
  for (const name of ["npm", "node"]) { write(`bin/${name}`, "#!/bin/sh\nexit 0\n"); chmodSync(path.join(dir, "bin", name), 0o755); }
  for (const f of ["check-complete.sh", "gate-paths"]) copyFileSync(new URL(`../scripts/${f}`, import.meta.url), path.join(dir, "scripts", f));
  git("init", "-q");
  write("src/a.js", "1\n");
  write("docs/probe-results.md", "none\n");
  write("docs/note.md", "x\n");
  const tested = commit();
  write("docs/probe-results.md", "recorded\n");
  assert.equal(revision(dir), tested, "recorded rows do not dirty a run");
  write("src/a.js", "edit\n");
  assert.equal(revision(dir), `${tested}-dirty`);
  write("src/a.js", "1\n");
  write("src/new.js", "x\n");
  assert.equal(revision(dir), `${tested}-dirty`, "an untracked file under a gated path dirties a run (by7.35)");
  rmSync(path.join(dir, "src/new.js"));
  write("docs/note.md", "edited\n");
  assert.equal(revision(dir), tested, "a docs-only change does not dirty a run (by7.36)");

  write("docs/probe-results.md", rows(`2026-12-16 @${tested}`));
  commit();
  assert.equal(gate(), 0, "rows observed on the current code");
  write("docs/note.md", "y\n");
  assert.equal(gate(), 0, "an uncommitted docs-only change does not fail the gate (by7.36)");
  commit();
  assert.equal(gate(), 0, "nor does a committed one (by7.36)");

  for (const [date, why] of [["2026-12-16", "no revision"], ["2026-12-16 @0123456789ab", "unknown revision"], [`2026-12-16 @${tested}-dirty`, "dirty revision"]]) {
    write("docs/probe-results.md", rows(date));
    commit();
    assert.notEqual(gate(), 0, why);
  }

  write("docs/probe-results.md", rows("2026-12-16 @0123456789ab"));
  commit();
  const unknown = spawnSync("bash", [path.join(dir, "scripts/check-complete.sh")], { encoding: "utf8", env, timeout: 6_000 });
  assert.notEqual(unknown.status, 0, "an unknown revision fails");
  assert.match(unknown.stderr, /unknown revision/, "an unknown revision is named as such, not a git fatal");

  write("docs/probe-results.md", rows(`2026-12-16 @${tested}`));
  commit();
  write("src/a.js", "2\n");
  assert.notEqual(gate(), 0, "uncommitted code");
  commit();
  write("docs/probe-results.md", `wording\n${rows(`2026-12-16 @${tested}`)}`);
  commit();
  assert.notEqual(gate(), 0, "a wording-only commit after a code change certifies nothing");
});
