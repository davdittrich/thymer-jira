# Probe results — Stage 0

The probes and their pass rules are in
[docs/designs/jira.md](designs/jira.md) (Stage 0, P0.1–P0.9). A result goes here
only after it was observed. Each entry gets its date and the observed output.
Raw JSON reports live in `probes/reports/` (untracked), redacted P0.7 fixtures
in `test/fixtures/`.

Run: `node probes/run-stage0.mjs --platform web|desktop [--port 9222] [--only P0.x]`
with `THYMER_ORIGIN`, `THYMER_WS_GUID`, `THYMER_HOST_GUID` (see `.env.example`), `JIRA_SITE`, `JIRA_CLOUD_ID` and a token (read as `ATLASSIAN_TOKEN` first, then `JIRA_TOKEN`) in `.env`
(never committed). Thymer runs with `--remote-debugging-port`; hot reload was
enabled autonomously by writing the same `hotreload-enabled` localStorage key
the enable button writes, then reloading (Thymer's own restore path), and was
removed again after the run.

The release gate (`scripts/check-complete.sh`) accepts a pass row only when its
Date cell reads `YYYY-MM-DD @<rev>` and the code has not changed since `<rev>`.
Both runners print `<rev>` and put it in their report; `run-cuj.mjs --record`
writes it, Stage-0 rows are written by hand. Commit before a run: a `-dirty`
revision does not count.

Clients observed on 2026-12-15: desktop Thymer 1.0.20 (Electron, Chrome 150) on
port 9224; web Thymer in Thorium (Chrome-based) on port 9222. Both logged into
the owner's workspace (`THYMER_ORIGIN` and `THYMER_WS_GUID` in `.env`).

## Stage 0: probes P0.1–P0.9

| Probe | Client | Status | Date | Observed |
| --- | --- | --- | --- | --- |
| P0.1 tenant_info CORS (optional per G7) | web | fail (non-blocking) | 2026-12-18 @fbcc95ee6731 | `tenant_info`: `TypeError: Failed to fetch` in 120 ms. First observed 2026-12-15: `GET https://exampleco.atlassian.net/_edge/tenant_info` from the Thymer origin: `TypeError: Failed to fetch` (no CORS headers; matches design Alternative C). The pasted cloudId works, so G7 covers it. Server-side curl returns 200 `{cloudId}` — the endpoint exists, only the browser is blocked. |
| P0.1 tenant_info CORS (optional per G7) | desktop | fail (non-blocking) | 2026-12-18 @fbcc95ee6731 | `tenant_info`: `TypeError: Failed to fetch` in 112 ms. First observed 2026-12-15: Same as web: `Failed to fetch` in ~35 ms. G7 pasted cloudId verified by P0.2 passing on the same origin. |
| P0.2 /myself Bearer + bad-token 401 headers | web | pass | 2026-12-18 @fbcc95ee6731 | `/myself` 200; bad token 401, no rate headers on it. First observed 2026-12-15: `GET /rest/api/3/myself` with Bearer: 200 (`accountId`, `timeZone` = Europe/Berlin). Bad token: 401. No `Retry-After` or `X-RateLimit-*` headers on the 401. |
| P0.2 /myself Bearer + bad-token 401 headers | desktop | pass | 2026-12-18 @fbcc95ee6731 | `/myself` 200; bad token 401, no rate headers on it. First observed 2026-12-15: Same as web. The gateway accepts PAT Bearer from both Thymer origins (CORS OK for GET). |
| P0.3 /search/jql paging, fields, comment cap (Q1), updated filter | web | pass | 2026-12-18 @fbcc95ee6731 | POST search 403 (XSRF block); GET search 200; `nextPageToken` pages; `fields=key` 200; `maxResults=150` returned 100 issues; `updated >=` filter 200. First observed 2026-12-15: POST /search/jql: **403 `XSRF check failed`** from the browser (see transport finding below). GET /search/jql: 200; two pages via `nextPageToken`; `fields=key` OK; `maxResults=150` returned exactly **100 issues** with full fields incl. comment arrays on all 100 — server caps the page at 100; max comments inside one issue: 15, `comments.length == total` in every sample (no truncation seen up to 15); `updated >= "2026-12-15 18:30"` (Europe/Berlin) filter: 200. Unbounded JQL (`ORDER BY updated DESC` alone): **400 "Unbounded JQL queries are not allowed here"** on this instance. |
| P0.3 /search/jql paging, fields, comment cap (Q1), updated filter | desktop | pass | 2026-12-18 @fbcc95ee6731 | POST search 403 (XSRF block); GET search 200; `nextPageToken` pages; `fields=key` 200; `maxResults=150` returned 100 issues; `updated >=` filter 200. First observed 2026-12-15: Same as web (page cap 100, max comments seen 15, restricted JQL required). |
| P0.4 SDK runtime | web | pass | 2026-12-18 @fbcc95ee6731 | `fetch`, `AbortSignal.timeout`, localStorage and `no-cors` fetch work; a call after 65 s returned 200. First observed 2026-12-15: `fetch`, `AbortSignal.timeout`, localStorage round-trip OK; cross-origin `no-cors` fetch to example.com resolved (opaque); a gateway call 65 s after load (simulating background) returned 200. |
| P0.4 SDK runtime | desktop | pass | 2026-12-18 @fbcc95ee6731 | `fetch`, `AbortSignal.timeout`, localStorage and `no-cors` fetch work; a call after 65 s returned 200. First observed 2026-12-15: Same as web; the 65 s delayed fetch returned 200 in the Electron renderer. |
| P0.5 rate limit under normal pacing | web | pass | 2026-12-18 @fbcc95ee6731 | 20 sequential calls, all 200. First observed 2026-12-15: 20 sequential `/myself` calls at 500 ms pacing: all 200, no 429. Response headers carry `ratelimit-policy: "jira-burst-based";q=100;w=1`, `x-ratelimit-limit: 100`, `x-ratelimit-remaining` hovering 97–99 (multiple buckets); `Retry-After` absent until a 429 (none seen). |
| P0.5 rate limit under normal pacing | desktop | pass | 2026-12-18 @fbcc95ee6731 | 20 sequential calls, all 200. First observed 2026-12-15: Same as web. |
| P0.6 token scope (search vs issue endpoints) | web | pass | 2026-12-18 @fbcc95ee6731 | Search 200; direct issue read 200. First observed 2026-12-15: GET search: 200. `GET /rest/api/3/issue/DEMOPL-4733`: 200. The token reads issues directly, not only via search. |
| P0.6 token scope (search vs issue endpoints) | desktop | pass | 2026-12-18 @fbcc95ee6731 | Search 200; direct issue read 200. First observed 2026-12-15: GET search: 200. `GET /rest/api/3/issue/DEMO-5245`: 200. |
| P0.7 real issue fixtures (redacted) | web | pass | 2026-12-18 @fbcc95ee6731 | 5 fixtures picked from 30 candidates; deleted after the run. First observed 2026-12-15: 5 issues recorded from 30 candidates (`DEMOTT-7614`, `DEMO-5245`, `DEMOFR-4529`, `DEMAL-942`, `DMO-1612`), richest first. Redaction: `accountId`/`displayName`/`emailAddress`/`avatarUrls`/`self` → REDACTED, emails and `[~account:…]` mention IDs rewritten; verified by pattern sweep before commit. |
| P0.7 real issue fixtures (redacted) | desktop | pass | 2026-12-18 @fbcc95ee6731 | 5 fixtures picked from 30 candidates; deleted after the run. First observed 2026-12-15: 5 issues recorded (`DEMO-5245`, `DEMOFR-4529`, `DEMAL-942`, `DMO-1612`, `DEMOFR-4559`/`DEMOPL-4733` across runs); same redaction applied. |
| P0.8 SDK write surface in scratch collection | web | pass | 2026-12-18 @fbcc95ee6731 | Scratch collection, record, markdown insert (3 items), linkobj read-back and child-first deletion all pass; cleanup called. First observed 2026-12-15: `createCollection` + `trashPlugin()` cleanup OK; `createRecord` is **synchronous** and returns the record guid; `insertFromMarkdown` true, line items appear ~1 s later (3 items for `- top` + nested leaf); **linkobj round-trip works only as `{type:'linkobj', text:{link,title}}`** — top-level `link`/`title` fields are silently dropped by `setSegments`; read-back goes through the `segments` **property** (items have no `getSegments` method); `record.prop('title').set()` OK; child-first deletion: leaf deletes, parent then deletes cleanly; events `lineitem.created`/`lineitem.updated`/`collection.updated` fire with `source.isLocal === true`. |
| P0.8 SDK write surface in scratch collection | desktop | pass | 2026-12-18 @fbcc95ee6731 | Scratch collection, record, markdown insert (3 items), linkobj read-back and child-first deletion all pass; cleanup called. First observed 2026-12-15: Same as web on every sub-check the probe runs. Not run on either platform: choice option via `saveConfiguration`, `url`/`record` field provisioning, `ev.trashed`, panel events, a write outside the 1 s window. P0.9's `400` check is recorded, not asserted. |
| P0.9 key in (...) size bound + missing-key behaviour | web | pass | 2026-12-18 @fbcc95ee6731 | `key in (...)` accepts at least 512 keys and rejects 1024; a query with a missing key returns 200. First observed 2026-12-15: Doubling: largest accepted chunk **≥ 512 keys**, first rejection at **1024** (exact bound between; design should chunk well below 512). `key in (<real>, MISSING-99999)`: **200** returning only the found issue — a missing key does **not** cause 400 on this instance, so the design's 400-bisect path is a safety net, not the normal route. |
| P0.9 key in (...) size bound + missing-key behaviour | desktop | pass | 2026-12-18 @fbcc95ee6731 | `key in (...)` accepts at least 512 keys and rejects 1024; a query with a missing key returns 200. First observed 2026-12-15: Same as web (≥512 accepted, 1024 rejected, mixed query 200). |

Refreshed 2026-12-18 @fbcc95ee6731 for release 0.2.0 (minimal without card, level prefixes, compact status bar). The installed Jira plugin was off on both clients. `node probes/run-stage0.mjs` exits 0 on desktop and on web.

| Client | P0.1 | P0.2-P0.9 | Slowest |
| --- | --- | --- | --- |
| desktop | fail (`Failed to fetch`, 57 ms) | all pass | P0.4 66 s, P0.5 20 s |
| web | fail (`Failed to fetch`) | all pass | P0.4 66 s, P0.5 20 s |

The rows above keep their first observed detail. The reports stay in `probes/reports/` (untracked).

Mobile: unavailable for autonomous CDP. The manual mobile row has not been run.

Note (2026-12-16, below the P0.7 rows): every `test/fixtures/issue-*.json` was re-scrubbed with
the fail-closed allow-list scrubber in `probes/scrub.mjs`. String values survive unchanged only
under structural keys (type, version, key, level, language, colorName, state, layout, created,
updated, resolutiondate, duedate, timeZone); every other string is letter-masked to `x` and
digit-masked to `0`, so names, account IDs, emails, IP addresses and internal ticket prose no
longer appear in the fixtures. Numbers survive only under `version`, `level`, `order`, `startAt`,
`maxResults`, `total` and `hierarchyLevel`; every other number is `0`. The 2026-12-15 text in the P0.7 rows above records the earlier key-based redaction
and is left unedited; 24 fixtures no test loaded were deleted at the same time.

## Transport finding that changes the design (must feed into Task 3)

`POST /rest/api/3/search/jql` is unreachable from any Thymer client with a PAT:
Atlassian answers **403 `XSRF check failed`** whenever the request carries a
full browser User-Agent and no session cookies. Evidence (2026-12-15, curl
bisection against the live gateway): default/curl UA → 200; bare `Mozilla/5.0`
→ 200; custom `ThymerJiraPlugin/0.1` → 200; full Chrome or Safari UA → 403,
regardless of `Origin`, `Sec-Fetch-*`, `Referer`, `Accept-Language`,
`X-Atlassian-Token: nocheck|no-check`, `X-Requested-With`, cookie omission, or
fetch vs XHR. `fetch` cannot override the User-Agent (forbidden header name),
so no in-page workaround exists. The legacy `GET /rest/api/3/search` is removed
(410, "migrate to /search/jql"), but **`GET /rest/api/3/search/jql` with query
parameters works from both Thymer origins** (200, paging via `nextPageToken`,
comma-joined `fields`; repeated `fields` parameters clobber each other).

Consequence for `src/jira.js`: search must use GET `/search/jql`. All probe and
fixture results above were produced with the GET transport.

## Q1 answers (recorded 2026-12-15)

- Comment cap inside `/search/jql` `fields=comment`: no truncation observed up
  to 15 comments (`comments.length == total` in all samples); the full cap was
  not reachable with available issues. Design keeps its own defensive cap.
- Page size with full fields: **100 issues per page** even when requesting
  `maxResults=150`; paginate with `nextPageToken`.
- Rate limit: `"jira-burst-based";q=100;w=1` policy headers on every reply; no
  429 in 20 sequential calls at 500 ms pacing; `X-RateLimit-*` present on 200s,
  absent on the 401 auth failure. The 10-minute refresh age stands.

## Instance facts recorded for later tasks

- `exampleco.atlassian.net` rejects unbounded JQL with 400 — every target and
  link query must carry a restriction (`updated >= …`, `key in (...)`).
- Myself reports `timeZone: Europe/Berlin`; `formatJqlTime` must use it.
## CUJ verification (task 7)

Autonomous CDP runs of probes/run-cuj.mjs against the live workspace and gateway. Mobile: CUJ 1-3 by hand per the design; no autonomous client available.

| CUJ | Client | Status | Date | Observed |
| --- | --- | --- | --- | --- |
| CUJ1 | desktop | pass | 2026-12-18 @3688d955855b | ok no token shows needs-token; ok a device without a token sends nothing; ok stored token shows ready; ok loading alone sends nothing; ok not run (manual or unit-proven): Test-connection UI and cloud-ID paste are manual rows per the design |
| CUJ2 | desktop | pass | 2026-12-18 @3688d955855b | ok the pasted key became a lineitem event the plugin saw; ok the line now holds a linkobj; ok its URL is the browse link and its title rendered; ok the rest of the line is unchanged; ok the link entered the hidden index with its title; ok exactly one gateway search for the pasted key |
| CUJ3 | desktop | pass | 2026-12-18 @3688d955855b | ok opening the page ran a round and stored jira.round; ok the target watermark was stored with its fingerprint; ok one ticket record appeared in the hidden tickets collection with its stamp; ok a second page within 10 minutes costs nothing (G5-3); ok not run (manual or unit-proven): a real Jira-side edit cannot be made by a read-only gate; the updated-filter and rewrite paths are unit-proven |
| CUJ4 | desktop | pass | 2026-12-18 @3688d955855b | ok round 1 initialised jira.reconciled; ok the reconciled stamp advanced after the daily reconcile; ok the still-matching ticket record stayed |
| CUJ5 | desktop | pass | 2026-12-18 @3688d955855b | ok the ticket record has a comments part in the hidden tickets collection; ok the comments part opens with its marker line; ok the comments carry author headers; ok the imported record finished its complete round; ok the note sits on the imported record above a plugin area; ok the stored hash was cleared; ok a second complete round rewrote the record; ok the user's own note above the marker surviv |
| CUJ6 | desktop | pass | 2026-12-18 @3688d955855b | ok a 401 shows the one plain message with its fix; ok after the halt this device sends nothing more (G6) |
| CUJ7 | desktop | pass | 2026-12-18 @3688d955855b | ok no Jira data on screen means zero requests (G5-1); ok not run (manual or unit-proven): stale-outside-view semantics follow from the stored watermarks (CUJ7 design note Q1a) |
| CUJ1 | web | pass | 2026-12-18 @fbcc95ee6731 | ok no token shows needs-token; ok a device without a token sends nothing; ok stored token shows ready; ok loading alone sends nothing; ok not run (manual or unit-proven): Test-connection UI and cloud-ID paste are manual rows per the design |
| CUJ2 | web | pass | 2026-12-18 @fbcc95ee6731 | ok the pasted key became a lineitem event the plugin saw; ok the line now holds a linkobj; ok its URL is the browse link and its title rendered; ok the rest of the line is unchanged; ok the link entered the hidden index with its title; ok exactly one gateway search for the pasted key |
| CUJ3 | web | pass | 2026-12-18 @fbcc95ee6731 | ok opening the page ran a round and stored jira.round; ok the target watermark was stored with its fingerprint; ok one ticket record appeared in the hidden tickets collection with its stamp; ok a second page within 10 minutes costs nothing (G5-3); ok not run (manual or unit-proven): a real Jira-side edit cannot be made by a read-only gate; the updated-filter and rewrite paths are unit-proven |
| CUJ4 | web | pass | 2026-12-18 @fbcc95ee6731 | ok round 1 initialised jira.reconciled; ok the reconciled stamp advanced after the daily reconcile; ok the still-matching ticket record stayed |
| CUJ5 | web | pass | 2026-12-18 @fbcc95ee6731 | ok the ticket record has a comments part in the hidden tickets collection; ok the comments part opens with its marker line; ok the comments carry author headers; ok the imported record finished its complete round; ok the note sits on the imported record above a plugin area; ok the stored hash was cleared; ok a second complete round rewrote the record; ok the user's own note above the marker surviv |
| CUJ6 | web | pass | 2026-12-18 @fbcc95ee6731 | ok a 401 shows the one plain message with its fix; ok after the halt this device sends nothing more (G6) |
| CUJ7 | web | pass | 2026-12-18 @fbcc95ee6731 | ok no Jira data on screen means zero requests (G5-1); ok not run (manual or unit-proven): stale-outside-view semantics follow from the stored watermarks (CUJ7 design note Q1a) |

## Re-verification after the code-review fixes (2026-12-16)

Every gate above was re-run against commit 16f0916 and later, after the twelve review
fixes landed (thymer-jira-5ch … x0s), several of which change live behaviour on every
run (URL encoding, guarded dispatches, lazy comments collection, rewrite rewiring).
Results, both platforms (desktop port 9224, Thorium web port 9222):

- `node scripts/live-gate.mjs` — exit 0; all rows pass (`me`, search pages over DEMOPL's
  501 issues, bad-token 401, redaction sweep).
- `node probes/run-stage0.mjs --platform desktop|web` — exit 0 each; "all required
  probes pass". P0.1 tenant_info stays the known non-blocking CORS fail by design (G7
  paste fallback); P0.9's missing-key behaviour recorded as 200 per its note.
- `node probes/run-cuj.mjs --platform desktop|web --record` — exit 0 each; CUJ1–CUJ7 all
  pass on both clients, cleanup verified (no harness-owned leftovers, no auth key).

The `--record` upserts found the CUJ rows already identical (same-day dates,
deterministic check names), so the tables above carry unchanged content — this note is
the record that they were re-verified against current code. Reports:
`probes/reports/{stage0,cuj}-{desktop,web}-2026-12-16.json`; Stage 0 also refreshed
eight fixture candidates under `test/fixtures/`. The one environmental repair needed
was re-keying hot reload on desktop (its `hotreload-enabled` localStorage key had been
removed by the previous session's cleanup; `probes/hotreload.mjs on` restores it).

## Re-verification after the ponytail-audit fixes (2026-12-16)

The five audit findings (thymer-jira-bxb … 9ym) changed the settings Save guard's
home, the paste failure table's home, a restart timer's ownership and the Stage-0
runner itself — all inside journeys CUJ1/CUJ2/CUJ6 exercise. Everything was re-run at
commit `8c31b05` and the fixture commit that followed, both platforms:

- Preflight `npm run build` + `node dev.js --check` — exit 0 each (~1 s).
- `probes/run-stage0.mjs --platform desktop|web` — exit 0 each (1 m 43 s / 1 m 33 s);
  P0.2–P0.9 pass, P0.1 the known non-blocking CORS fail. The desktop run started with
  the hotreload key absent and proved the new self-keying fix end to end: it enabled
  the host itself, pushed successfully and restored the pre-run state at exit.
- `probes/run-cuj.mjs --platform desktop|web --record` — exit 0 each (1 m 23 s / 55 s);
  CUJ1–CUJ7 all pass on both clients. The `--record` upserts again found byte-identical
  rows, so the tables above are unchanged; this note is the fresh certification.
- Cleanup verified by read-only CDP evaluation afterwards: no auth key and no
  hotreload key left on desktop (`{authCleared: true, hotreloadPresent: false}`).

Reports: `probes/reports/{stage0,cuj}-{desktop,web}-2026-12-16.json` (overwritten with
this run). Stage 0 refreshed the fixtures again: one changed candidate plus seven new
ones under `test/fixtures/`, committed. Unit suite stands at 113 tests, all green.

## Re-verification after the caveman-review wave (2026-12-16)

Everything re-run at `2f4829c` and its fixture commit. That wave touched the settings
Save/Test identity branches, the paste failure table, the collection-provisioning
identity filter, description fence rendering and the session cache cap — exactly what
CUJ1/2/4/5 and Stage 0 exercise. Both platforms:

- Preflight `npm test` (117/117), `npm run build`, `node dev.js --check` — exit 0 each.
- `probes/run-stage0.mjs --platform desktop|web` — exit 0 each; P0.2–P0.9 pass, P0.1
  the known non-blocking CORS fail. The desktop Stage-0 and CUJ runs exercised bxb's
  full self-key cycle: key absent → "enabling hot reload…" → push accepted → restored
  to absent at exit. The web run showed no self-key lines because its key pre-existed —
  restore only undoes what the run keyed, by design.
- `probes/run-cuj.mjs --platform desktop|web --record` — exit 0 each (1 m 24 s / 58 s);
  CUJ1–CUJ7 all pass on both clients; the `--record` upserts again found byte-identical
  rows, so this note is the certification.
- Cleanup verified afterwards by read-only CDP check: `{authKeyAbsent: true,
  hotReloadKeyAbsent: true}` on desktop.

Stage 0 refreshed the fixtures once more: nine new candidates under `test/fixtures/`,
committed. Unit suite stands at 117 tests, all green.
## SDK facts outside Stage 0

| Probe | Platform | Result | Observed | Detail |
| --- | --- | --- | --- | --- |
| iq8k createLineItem keeps meta passed as properties | web | pass | 2026-12-17 @4971de1cceb0 | One scratch collection and record; `createLineItem(null, null, "text", segs, {"jira.test": "1"})`. The created handle, the first `getLineItem` (try 0) and `getLineItems` all show `props {"jira.test": "1"}`; after a page reload and a fresh plugin push the line still carries it. Scratch collection trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 embeds of a record in a hidden collection | web | partial | 2026-12-17 @5528310dcfc1 | Scratch hidden collection (`hidden_completely`, sidebar and command palette items off) with record "PROBE-1 Hidden ticket"; scratch visible note. A text line with a `ref` segment `{guid, title}` to the hidden record renders as a link with the given title and keeps the segment after a page reload. A `transclusion` line created with a `ref` segment `{guid}` (record guid or line guid) stores no segments (`[]` on read-back and after reload) and renders "This container does not refer to a valid item."; the SDK types name the line type only (`thymer-types.d.ts` 1390, 2685). Scratch collections trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 open a record of a hidden collection from a note | web | pass | 2026-12-17 @c1d7996 | Scratch hidden collection (hidden_completely, sidebar and command palette items off) with record "PROBE-B Hidden ticket" and one body line; scratch visible note with a text line holding a ref segment {guid, title} to it. A left mouse click on the ref opens the hidden record in the panel, body shown (getActivePanel().getActiveRecord().guid equals the hidden record). navigateTo({type: "edit_panel", rootId: <hidden record>}) opens it too. The hidden record's getBackReferences() returns one entry {record: <note>, kind: "line", lineItemGuid: <ref line>}, and its Backreferences panel lists the line. openRecordInThisPanel is a PluginViewContext method (thymer-types.d.ts 4010), not a panel method, so it does not apply. Scratch collections trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 native embed of a hidden record via `props.itemref` | web | pass | 2026-12-17 @0e55012 | Thymer's own app code builds an embed as `type "transclusion"` with `props.itemref = <guid>` (read from the loaded app script; the field is not in the SDK types). Scratch hidden collection (`hidden_completely`) with record "PROBE-NP Hidden ticket" and one body line; scratch visible note. `createLineItem(null, after, "transclusion", null, {itemref: <hidden record>})` renders the whole hidden record (title and body) inside the note; `{itemref: <body line>}` renders that single line. Both keep `props.itemref` after a page reload and render again. `getLineItems(false)` on the note then includes the embedded record and line. `insertFromMarkdown("![](^<guid>)")` does not make an embed: it inserts "!" plus a linkobj. Scratch collections trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 peek panel for a hidden record | web | pass | 2026-12-17 @0e55012 | With the scratch note open, `ui.createPanel({afterPanel: <active panel>})` adds a split panel (`getPanels().length` 1 to 2); `navigateTo({type: "edit_panel", rootId: <hidden record>})` on it shows the hidden record, while the first panel still shows the note. `ui.closePanel(panel)` closes it (`getPanels().length` back to 1). |
| kvl7 backreferences of embeds and embedded item shape | web | pass | 2026-12-17 @08f3ea3 | Scratch hidden collection with record "P12 ticket" (body line plus one nested line); three scratch notes: note one embeds the record (`transclusion`, `props.itemref` = record), note two embeds the record, note three embeds only the first body line (`itemref` = line). The record's `getBackReferences()` lists all three as `{record: <note>, kind: "line", lineItemGuid: <embed line>}`, the single-line embed included. After `trash()` of note two (`getRecord` then returns null) its entry is gone; the other two stay. Note one's `getLineItems(false)` returns its own lines (`record.guid` = note), the `transclusion` line (`record.guid` = note, `props.itemref` = record), then the embedded record as an item of `type "document"` (guid and `record.guid` = hidden record, `parent_guid` = hidden collection) and its body lines (`record.guid` = hidden record, `parent_guid` = their parent in the hidden record, nested line included). Scratch collections trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 typed /jira trigger line | web | partial | 2026-12-17 @3efbb27 | Scratch note; real key events (`Input.dispatchKeyEvent`) after Enter on a new line. Typing "/" opens Thymer's own command menu; with "jira ABC-123" typed it offers only "Search lines for \"jira ABC-123\"". Enter picks that entry and opens Thymer's "Search for a line to link or transclude" picker ("No results"); the user must press Escape. The line still holds the literal text `/jira ABC-123` (saved; before Enter the new line was not yet in `getLineItems`), and a plugin listener receives `lineitem.created` and `lineitem.updated` for it with `lineItemGuid`, `recordGuid`, `collectionGuid`, `parentGuid`, `afterGuid`, `type` and `metaProperties`. A "/" prefix therefore reaches the plugin but collides with Thymer's menu. Scratch collection trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 trigger prefix characters | web | partial | 2026-12-17 @13e9138 | One scratch note per character; real key events: Enter after "start", type `<char>ABC-123`, Enter, type "after", Escape. For `! ; % ~ = + $ & ^ > \` the note reads back as three `text` lines: "start", the literal `<char>ABC-123`, "after" (no Thymer menu took Enter, no format change; `>` does not make a quote). For `\|` only "start" remains: the typed line and "after" are not in the note. Scratch collection trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 plugin commands in the slash menu | web | fail | 2026-12-17 @a48e382 | A probe plugin registers `ui.addCommandPaletteCommand({label: "Zqx Embed probe ticket"})`. In a scratch note, typing "/" then "Zqx" shows only Thymer's "Search lines for \"Zqx\"" entry: plugin palette commands are not offered in the "/" menu (its entries come from link targets and collections). Ctrl+P with "Zqx" lists "Zqx Embed probe ticket" in the command palette, beside the commands of other plugins. The SDK documents no slash-menu API. Scratch collection trashed; localStorage keys restored to the pre-run snapshot. |
| kvl7 native table write from a plugin | web | fail | 2026-12-17 @438556c | No route writes a native table. Scratch collection "kvl7.23 probe" with note "table probe" and record "trash probe". (1) Route A fails: `createLineItem(null, null, "table", null, null)` returns null, and so do `"table-row"`, `"table-cell"` and `"table-column"` at the top level, `"table"` with `[]` and `{}`, and `"table"`, `"table-row"`, `"table-cell"` under a `block` parent; no line is added. Control in the same batch: `"ulist"` and `"block"` return a line. The app code behind `createLineItem` accepts only text, task, heading, ascii-banner, quote, block, olist, ulist, image, file, artifact, ref, transclusion, query and media, so the table types are refused before any write. (2) Route B fails: `insertFromMarkdown` of a two-row GFM table with header (leading pipes, no pipes, aligned `|:---|---:|`) writes only `text` lines at the top level (`| Key | Summary |`, `| --- | --- |`, rows), the link as a `linkobj` segment in its row line; `insertFromPlainText` with tabs writes `text` lines; `insertFromHTML` of a `<table>` writes one `block` with `props {language: "plaintext"}` holding ASCII box lines. No `table`, `table-row` or `table-cell` type appears; the screenshot shows plain pipe text and a code-style box, no grid. (3) Cell content: not testable, no cell can be created. (4) Header: neither route writes a header flag; the header is a plain `| Key | Summary |` text line and `| --- | --- |` follows as another text line, and `props` is null. (5) Update: not testable on cells; no table, row or cell exists to change, move or delete. (6) Meta: not testable on a row (the create returns null before props apply). (7) Persistence: the one page reload and a fresh plugin push read back the same 27 lines (guid, type, parent, segments, props identical), none of a table type. (8) Row position: not testable, no row can be created. (9) Short row: not testable. (10) `getAllRecords()` does not list a record after `record.trash()`: the collection listed [note, trash probe] before; the very next `getAllRecords()` call after `trash()` returned only the note, and so did reads 1 s and 4 s later and after the page reload; `data.getRecord(guid)` returns null at once. The trashedGuids guard in `scanTickets` (l70f) is not needed for a record trashed in this client; this probe did not test a trash made on another device. Thymer's own demo content builds tables as `table` > `table-row`, `table-column`, `table-cell` items, but only inside the app (a read-only prototype), not through the plugin API; the Thymer desktop MCP `create_line_item` doc lists the three table types, a different route not tried here. Plugin push needed `hotreload-enabled` set (one extra reload) and a final reload to restore the keys. Scratch note and collection trashed (`getAllCollections` then lists no "kvl7.23 probe"); localStorage keys restored to the pre-run snapshot. |
| kvl7.31 trash made on another client | web (A, trasher) + desktop (B, watcher) | pass | 2026-12-17 @41a5d6c | B's `getAllRecords()` does not list the record when B's trash event arrives. Scratch collection "kvl7.31 probe" with record "trash probe B", both made in client A (`data.createCollection()`, `saveConfiguration({...conf, name})`, `col.createRecord("trash probe B")`). B (probe plugin pushed with `refreshPlugin`) listened with `events.on(name, fn, {collection: "*"})` for `record.updated`, `record.created`, `record.moved`; `events.on("record.trashed", ...)` throws `[EventsAPI] Unknown event: "record.trashed"`, so the SDK has no such event and the trash arrives as `record.updated`. Positive control: before the trash B's `getAllRecords()` on the cached collection object listed the record (1 record). Then A called `record.trash()`. B's `record.updated` event had `trashed: true`, `properties: null`, `source: {isLocal: false, userId: "P000000000"}`, `recordGuid`, `collectionGuid`, `parentGuid/afterGuid/type/metaProperties: null`. Inside the handler, before any await, B called `col.getAllRecords()` (returns a Promise) and `data.getRecord(guid)`. Result: `getRecord` returned null at once; `getAllRecords()` returned 0 records (record not listed) 5 ms after the event, and 1002 ms and 4001 ms after it (`getRecord` null at both). Sync delay: A's `trash()` call to B's event 727 ms (same machine clock); A's own event came 9 ms after the call, and A's reads after its event were the same (not listed at 1, 1624, 4624 ms). The trashedGuids guard (l70f) is therefore not needed for a record trashed on another client: by the time the event arrives, `getAllRecords()` already drops it. Limit: one trash, one record, a collection with no other record, a quiet link; a slow sync or a busy client was not tested. Probe plugin push needed `hotreload-enabled` (host plugin LanguageTool) in each client: 2 reloads per client (on, off), 4 in all; localStorage hotreload keys equal the pre-run snapshot in both clients. Scratch record and collection trashed (`collection.trashPlugin()`; `getAllCollections` then lists no "kvl7.31 probe" in A or B). |
| kvl7.43 a configuration save reloads the plugin on every client | web + desktop | pass | 2026-12-18 @1391366bca8f | Jira 0.1.0 installed from the GitHub URL, running on both clients. `node probes/run-config-reload.mjs`: one `saveConfiguration` of the Jira plugin (found by guid) with one extra key `custom.probeReload`. A read-only CDP poll of Jira's copy record in the line-commands registry saw it `replaced` on web after 753 ms and on desktop after 251 ms, with 0 poll errors. Saving the original configuration back (hash `5f8519d8c11e`, 741 bytes; read back equal) replaced it again on both clients (752 ms, 251 ms). The hotreload keys were restored on both clients. This confirms the design's rule that a saved setting reloads every device. |
| kvl7.69 a page reload right after a write drops the write | web + desktop | pass | 2026-12-18 @e0d533e | A hot-loaded plugin saved the installed Jira plugin's configuration with `off: true`. When the page reloaded within milliseconds, the save read back `true` at once and `false` after the reload. With a 10 s wait before the reload, the save held: after reloading both clients, the line-commands registry was absent on both. The same save with `off: false` brought `jira` and `jira-jql` back on both. `trashPlugin()` on a hidden collection behaves the same way: trash plus an immediate reload undid the trash, and trash plus a 10 s wait held on both clients. `probes/run-cuj.mjs` waits 10 s after its cleanup for this reason. |
