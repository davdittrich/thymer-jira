#!/usr/bin/env bash
# Epic DoD gate (thymer-jira-1zk items 2-4): every completion command must exit 0 and
# docs/probe-results.md must hold pass rows for Stage 0 and CUJ 1-7 on web+desktop, each observed on the current code.
set -euo pipefail
cd "$(dirname "$0")/.."

# What a pass row certifies, one pathspec per line; probes/page.mjs revision() reads the same file (by7.36).
# Stage 0 rewrites test/fixtures itself, so those are left out.
mapfile -t paths < scripts/gate-paths

# Edited but uncommitted code cannot be covered by committed evidence (thymer-jira-jhk.26):
# commit the change (with fresh pass rows) or revert it; the revision check below only sees commits.
if [ -n "$(git status --porcelain -- "${paths[@]}")" ]; then
  echo "uncommitted code changes under: ${paths[*]} — commit (with fresh pass rows) or revert before this gate can pass" >&2
  exit 1
fi

# Each required row names the revision it was observed on, and the code must not differ since then
# (thymer-jira-0wv, by7.24). An unknown or -dirty revision fails. Checked first: it is cheap.
rev_cell='\| pass \| [0-9]{4}-[0-9]{2}-[0-9]{2} @([0-9a-f]{7,40}) \|'
check_row() { # $1: ERE for the start of the row, $2: its name
  local row
  row=$(grep -E -m1 "$1" docs/probe-results.md) || { echo "missing pass row: $2" >&2; exit 1; }
  [[ $row =~ $rev_cell ]] || { echo "no tested revision (pass | <date> @<rev> |) on the row: $2" >&2; exit 1; }
  git cat-file -e "${BASH_REMATCH[1]}^{commit}" 2>/dev/null || { echo "unknown revision: $2 names ${BASH_REMATCH[1]}, which is not a commit of this history; re-run and record it" >&2; exit 1; }
  git diff --quiet "${BASH_REMATCH[1]}" HEAD -- "${paths[@]}" || { echo "stale evidence: $2 was observed on ${BASH_REMATCH[1]}; re-run and record it" >&2; exit 1; }
}
for platform in web desktop; do
  for p0 in 2 3 4 5 6 7 8 9; do # P0.1 (tenant_info CORS) is allowed to fail
    check_row "^\| P0\.$p0 [^|]*\| $platform \| pass \|" "P0.$p0/$platform"
  done
  for cuj in 1 2 3 4 5 6 7; do
    check_row "^\| CUJ$cuj \| $platform \| pass \|" "CUJ$cuj/$platform"
  done
done

npm test
npm run check
node scripts/live-gate.mjs

echo "check-complete: all gates and recorded rows pass"