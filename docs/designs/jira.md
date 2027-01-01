# Jira tickets in Thymer

*   **Author:** davdittrich
*   **Status:** Accepted and implemented (D1, D2 and the ticket store decided; Open Questions list what is still open). Updated 2026-12-18.
*   **Date:** 2026-12-15

--------------------------------------------------------------------------------

## Overview

`thymer-jira` is a Thymer plugin that pulls Jira Cloud ticket data into Thymer.
It reads Jira and never writes to it. It has three functions:

1.  **Links.** The user pastes an issue key (`PROJ-123`) or an issue URL into a
    line. The plugin turns it into a link whose text shows ticket data in a
    format the user sets, for example `PROJ-123 Fix login (In Progress)`. The
    plugin updates that text when the ticket changes.
2.  **Queries.** The user puts a JQL query on a note. The plugin lists the
    matching tickets in that note: one link line per ticket, in query order,
    with the record of the ticket embedded below the line at level extended or
    complete (minimal shows the link line only).
3.  **Sync.** The plugin keeps those tickets in step with Jira, one way only.
    Jira changes reach Thymer. Thymer changes never reach Jira.

Every ticket has one record in a hidden "Jira tickets" collection that only the
plugin writes. A ticket shows one of three detail levels: **minimal** (key,
title and status), **extended** (plus priority, assignee and description) and
**complete** (plus the comments). The user sets the fields of each level in the
settings (see "Levels").

The plugin calls Jira directly from the Thymer client, with no server in
between. It uses the Atlassian gateway (`api.atlassian.com/ex/jira/<cloudId>`)
and the user's personal API token as `Authorization: Bearer`. This is the only
route a browser can use without an app registration: the site address
(`<site>.atlassian.net`) sends no CORS headers.

The plugin is a port in intent of the Logseq plugin
[logseq-jira](https://github.com/adyscorpius/logseq-jira). It follows the
conventions of the author's other Thymer plugins (`../thymer-todo`,
`../thymer-languagetool`).

## The Problem

The author tracks work in Jira and takes notes in Thymer. Today a ticket in a
note is a bare key or a pasted URL. It shows no title and no status, and it
goes stale the moment the ticket changes. To see the state of a set of tickets,
the author leaves Thymer and opens Jira. Copying ticket data by hand is slow and
goes out of date.

Logseq users solved this with logseq-jira. Thymer has no such plugin, and the
Logseq code does not carry over: Thymer has a different plugin SDK, a different
data model (collections, records, line segments) and different hooks.

Three constraints shape the solution:

*   **No app registration.** The author can create personal API tokens but
    cannot register an OAuth app in the company's Atlassian account.
*   **No server.** The plugin runs inside Thymer on every client (web, desktop,
    mobile). A browser cannot call `<site>.atlassian.net` with a token, because
    that host sends no CORS headers. The gateway does send them.
*   **The route is undocumented.** On 2026-12-15 the gateway accepted the
    author's personal token as Bearer for `GET /myself`, `GET /search/jql` and
    `POST /search/jql`, tested with cURL. No Atlassian page documents this use.
    Atlassian can change it without notice.

The proposed solution is a client-only plugin that reads Jira through the
gateway. It keeps the token on each device, caches ticket data, and batches its
requests.

## Goals

*   **G1 Links.** A pasted key or issue URL becomes a link with ticket data in
    the user's format. The link text updates when the ticket changes. Text the
    user typed on the same line is never changed.
*   **G2 Queries.** A JQL query on a note lists its tickets in that note, in
    query order. Running it again creates no duplicates: the Jira ID (site and
    issue key) identifies the ticket record.
*   **G3 Sync.** Ticket records follow Jira whenever Jira data is on screen (at
    most every 10 minutes) and on command. Jira overwrites only the parts of a
    ticket record that the plugin owns. The user's own lines in a result note,
    outside its plugin region, are never touched. A ticket that leaves a query
    loses its line in that note in the next round. Its record is trashed only by
    the daily orphan pass, and only when nothing names it.
*   **G4 Detail levels.** Minimal, extended and complete are all available in
    the first release. The level decides which Jira fields are requested, so a
    lower level costs less data. Comments are fetched only for the complete
    level, and the plugin writes them to the comments part of the ticket
    record.
*   **G5 Efficiency.** "Efficient" means few requests, small replies, few writes
    and little CPU on every client. Targets, ordered by expected saving. Items
    marked (Stage 0) depend on a probe.
    1.  **Refresh only while Jira data is on screen.** A refresh round starts
        when a page with a Jira link or the result note of a query is opened or
        focused, and the last round is 10 minutes old or more. With no Jira data
        on screen, the plugin sends no request. One exception: a save of a new
        or changed query, of a changed site, template, level or field list, or
        during a round starts one round on the device that saved, whatever the
        age.
    2.  **One round covers the whole workspace.** A round refreshes every
        linked ticket, every stored ticket and every query, not only what is on
        screen. Pages opened later in the same 10 minutes cost no request. A
        round runs two searches per query (its keys, then its changed tickets)
        and one search per chunk of link keys (probe P0.9).
    3.  **One round per workspace, not per device.** Thymer syncs records and
        line text between devices. The round's start time is shared. A device
        that sees a round less than 10 minutes old sends nothing and receives
        the results through Thymer. Two devices that start in the same second
        both fetch once; concurrent creates (hidden collections or new ticket
        records) resolve deterministically by lowest-GUID tie-breaker
        (`../thymer-todo/src/thymer.js:127-134`), so no lock is needed.
    4.  **Only changed tickets travel.** A refresh asks
        `key in (...) AND updated >= <watermark>` (links) or
        `<user JQL> AND updated >= <watermark>` (sync). When nothing changed,
        the cost is one membership search (key and `updated`) and one batch search per query, and one
        search per link chunk. A key whose `updated` in the membership the filter
        would drop is in no chunk. The batch searches return at most the tickets
        updated inside the 2-minute overlap window, and nothing is written
        (skipped by hash).
    5.  **Comments come with the search (Stage 0).** The complete level reads
        comments through the search's `comment` field. A ticket with more than
        20 comments costs one more request. A new comment changes `updated`, so target 4 picks it up.
    6.  **Batches as large as the API allows (Stage 0).** One request covers as
        many tickets as `/search/jql` returns per page with the requested
        fields, expected 100. The plugin reads the real limit from the API.
    7.  **No line scan.** The plugin keeps a shared index of the links it owns
        (line, page, key). It finds every link and tells whether an opened page
        holds Jira data by a lookup in that index, never by scanning lines.
    8.  **No full scan per sync.** The plugin builds the Jira-ID-to-record map
        once and keeps it current through record events. It does not read every
        record on each sync.
    9.  **Each request asks only for its fields.** The detail level decides the
        `fields=` list.
    10. **An unchanged ticket causes no write.** A stored hash of the Jira-owned
        values decides.
    11. **No polling timer.** Refresh runs only as in item 1, and on command.
    12. **Quota respect.** The plugin waits for `Retry-After` and stops after a
        `401` until the token changes.
    13. **Speed as seen.** Cached text shows at once. A pasted key shows ticket
        data within 1.5 s of editor idle plus one request. The 1.5 s comes from
        the Thymer editor: a write within about 1 s of typing is lost
        (`../thymer-languagetool/docs/probe-results.md:139-141`).
*   **G6 Reliability.** Every failure has one plain message that says what to
    do. The failure classes are:
    *   bad token (`401`);
    *   wrong site or cloud ID;
    *   no permission (`403`);
    *   not found or bad query (`404`/`400`);
    *   rate limit (`429`);
    *   server error (`5xx` or invalid reply);
    *   offline.

    No failure erases link text or record data that is already there.
*   **G7 Setup.** The user enters the site and the token once per device. The
    plugin looks up the cloud ID. If the lookup fails in the browser, the user
    pastes the cloud ID once, and the plugin checks it with `GET /myself`.
*   **G8 Clients.** It works on Thymer web and desktop. It works on mobile once a
    manual probe confirms it there.
*   **G9 Token safety.** The token stays in per-device `localStorage`. It is never
    stored in the shared plugin configuration, never logged, and never sent to
    any host other than `api.atlassian.com`. A Clear token command removes it.

## Non-Goals

*   Writing anything to Jira: no status change, no comment, no new ticket.
*   Jira Data Center and Server. They have no gateway and would need a relay or
    an admin CORS allow-list.
*   OAuth, a second Jira account, and org-mode support.
*   A relay or any other server.
*   Faithful rendering of Jira rich text. Descriptions and comments arrive as
    Atlassian Document Format (ADF). The plugin converts paragraphs, lists,
    code and tables, renders mentions as their text, and replaces media with a
    placeholder pointing to Jira.
*   Trashing a ticket record at once when a ticket leaves a query. Only the
    daily orphan pass trashes records, and only those that nothing names.
*   Attachments, worklogs, history, and custom-field mapping beyond the named
    fields.
*   Protection against a hostile plugin in the same workspace. Any plugin on the
    same origin can read `localStorage`. The README states this risk.

## Open Questions

*   **Q1 Targets.** The 10-minute refresh age in G5 is a proposal. G5 items 5
    and 6 need Stage 0 data: does the search return all comments or a capped
    number, and what page size does `/search/jql` allow with fields? Probe
    P0.5 (rate limit) decides whether the age must be longer.
*   **Q1a Brief divergence.** G5 items 1-3 change the brief, which kept the
    watermark per device and refreshed on startup and focus. Data read outside
    a page with Jira data (global search, for example) is as old as the last
    round, until Jira data is on screen again or the user runs "Refresh now".
    Accepted by the author on 2026-12-15.
*   **Q2 Stage 0.** Probes P0.1-P0.9 (P0.1 optional if pasted cloud ID works,
    per G7) must pass from real Thymer origins before the Technical Plan is
    final. One failed probe blocks the whole release, because all three
    functions ship together.
*   **Q3 Link segment verification.** D1 is decided as `linkobj` (option A);
    probe P0.8 verifies `linkobj` read and write behaviour in the Thymer SDK.

## Critical User Journeys (CUJs)

### CUJ 1: First setup

*   **Given**: the plugin is installed and the device has no token.
*   **When**: the user opens the plugin settings, enters the site
    (`<site>.atlassian.net`) and a personal API token, and selects Test
    connection.
*   **Then**: the plugin finds the cloud ID (or asks the user to paste it),
    calls `GET /myself`, and shows the account name. The token is stored on
    this device only. A second device without a token still shows the links
    and records that other devices refreshed, because Thymer syncs them. It
    sends no request, and its status shows "needs token" until the user enters
    one there.

### CUJ 2: Paste a ticket

*   **Given**: setup is done. A note is open.
*   **When**: the user pastes `PROJ-123` or its URL into a line and stops
    typing.
*   **Then**: after the editor is idle for 1.5 s, the key becomes a link with
    text in the user's format. A paste always fetches its keys. The rest of
    the line is unchanged. On a device without a token
    the key stays plain text, and the status shows "needs token".

### CUJ 3: A ticket changes

*   **Given**: a note holds links to `PROJ-123` and `PROJ-456`. Their status
    changed in Jira.
*   **When**: the user opens that note on any device, and the last round is
    10 minutes old or more.
*   **Then**: the stored text shows at once. That device runs one round, which
    fetches only the changed tickets of the whole workspace (G5 item 2 counts
    the requests), and updates the link text. Thymer carries the new text to the
    other devices. Opening another page with Jira data in the next 10
    minutes, on any device, sends no request. A link whose text the user
    edited by hand is left alone.

### CUJ 4: Run a JQL query on a note

*   **Given**: setup is done. A note is open.
*   **When**: the user types
    `!jira-jql project = PROJ AND sprint in openSprints()` on a line of the note
    and presses Enter. The settings panel does the same through its
    "Use the open note" button.
*   **Then**: the command text becomes one code segment, so it never fires
    again. The plugin saves the query for the note and reloads. After the
    reload, a round fills the note at once, whatever the age of the last
    round. The note then holds a marker
    line and one link line per ticket, in query order, with the record of the
    ticket embedded below each line. Later rounds update the records of changed
    tickets only. The user's own lines in the note survive. A ticket that
    leaves the query loses its line in the next round.

### CUJ 5: Complete view

*   **Given**: a query at the complete level.
*   **When**: a round runs and a ticket has new comments.
*   **Then**: the comments part of the ticket's record is rewritten with the
    current comments. The embed below the line of the ticket shows them. The
    user's own lines are elsewhere and are not touched.

### CUJ 6: Something fails

*   **Given**: the token was revoked, or the device is offline.
*   **When**: a round runs.
*   **Then**: the status shows one message, such as "Jira rejected the token.
    Enter a new token in settings." or "Offline. Showing saved data." After a
    `401` the plugin stops sending requests on this device until the token
    changes and restores the previous round start time so other devices are not
    blocked. After an offline, rate, or server failure, a short cooldown
    (at least 60 s) is recorded so focus events do not trigger a retry storm.
    Existing link text and records stay as they were.

### CUJ 7: Synced data read outside a page with Jira data

*   **Given**: a ticket record not refreshed for two hours. The ticket moved to
    "In Progress" in Jira an hour ago. No page with Jira data was opened since.
*   **When**: the user runs a Thymer search that reads the ticket record.
*   **Then**: Thymer shows the old status, because no round ran. The data is as
    old as the last round. It becomes current when any page with Jira data is
    opened, or on "Jira: Refresh now". This is the accepted cost of G5 item 1
    (Q1a).

## Technical Plan (Architecture)

This plan is fixed only after Stage 0 (Q2). **D1** is decided: links are
`linkobj` segments in the line (option A). **D2** is decided: an own
ADF-to-Markdown converter.
Everything else follows from the goals or from code that already works in
`../thymer-todo` and `../thymer-languagetool`.

### Modules

Eight source modules and one shared package. Each hides a lot behind a small interface. Callers and
tests use the same interface. No module exists only to pass calls through.

```text
                 Thymer client (web / desktop / mobile)
 ┌───────────────────────────────────────────────────────────────────────┐
 │ plugin.js    wiring: events, commands, status bar                     │
 │   │                                                                   │
 │   ├── settings.js settings panel (draws only, reads/writes device.js) │
 │   ├── device.js   token + cloud ID in localStorage (adapted)          │
 │   │                                                                   │
 │   ├── refresh.js  refresh(deps) -> summary                            │
 │   │                round, watermarks, link + record writes            │
 │   │                                                                   │
 │   ├── issue.js    PURE: keys, templates, levels, plan, ADF-to-MD,        │
 │   │                JQL/redact                                           │
 │   │                                                                   │
 │   ├── store.js    collections, records, lines (SDK); plugin.js: UI    │
 │   │                                                                   │
 │   ├── paste.js    the paste journey: scan, fetch, one write           │
 │   │                                                                   │
 │   ├── thymer-line-commands "!name args" commands                      │
 │   │                                                                   │
 │   └── jira.js     connect({ site, token, ... }) -> { cloudId, me,     │
 │                    search }                                           │
 │                   gateway, Bearer, cloud ID, paging, pacing, errors   │
 └─────────────────────────────────┬─────────────────────────────────────┘
                                   │ HTTPS, Authorization: Bearer
                                   ▼
             api.atlassian.com/ex/jira/<cloudId>/rest/api/3/...
```

| Module | Interface | What it hides |
| --- | --- | --- |
| `jira.js` | `async connect({ site, token, cloudId?, fetch, now, sleep, pace, cancelled })` returns `Promise<{ cloudId, cancelled(), me(), fields(), search(jql, fields, opts?) }>`. `me()` includes `timeZone`. `fields()` lists the Jira fields of the site. `search` is an async iterator of issues. Every failure is a thrown `JiraError` with one `kind`. | Site normalization, cloud ID lookup, gateway URL, Bearer header, origin pin, `redirect: "error"`, pacing, `Retry-After`, timeouts, `nextPageToken` paging, page size, status-to-kind mapping, pure masking of the token in messages. Adapted from `../thymer-todo/src/vikunja.js:393-471`. |
| `issue.js` (pure) | `keysOf(segment, site)`, `render(template, issue)`, `fieldsFor(level, template, fields?)`, `levelFields(fields, level)`, `owned(level, issue, list?)`, `readStamp(text)`, `stale(row, level, fields?)`, `plan(issues, rows, level, fields?)`, `resolveLevel(target, config)`, `highestLevel(levels)`, `fieldsMd(list, issue)`, `fieldText(value, cell?)`, `tableColumns(fields, level)`, `tableSignature(columns, tickets, site)`, `resultTable(columns, issues, site)`, `toMarkdown(adf, tables = true)`, `formatComments(comments, timeZone, total)`, `formatJqlTime(epochMs, timeZone)`, `withUpdatedFilter(jql, since, order?)`, `unknownTokens(template)`, `linkTitle(issue, template)`, `linkify(segments, site, template, issues)`, `resultSegments({ title, url })`, `browseUrl(site, key)`, `normalizeSite(site)`, `redact(text, token)` | Key and URL syntax, the token table of the template, the levels and their field lists, what each level owns, the value hash and the stamp, the ADF node table, the cell text, columns, size and signature of a result table, comment formatting, JQL time and `ORDER BY`-safe filter formatting, and the rules "Jira wins on owned fields", "skip unchanged" and "a higher stored level is never stale". |
| `store.js` | `recordName(data, guid)` returns a record's name, `""` for an unknown guid, and needs no opened store. `openStore(data, events, deps?)` returns `{ state, tickets, lines, results, embeds, off }`. `state` exposes `getRound`, `setRound`, `getWatermark`, `setWatermark`, `getReconciled` and `setReconciled`. `tickets` provides `rows()`, `upsert(issue, owned, rendered)`, `guidOf(key)` and `trashOrphans(opts)`. `lines` provides `index`, `add`, `pins`, `namedKeys`, `settled`, `eligibleForPaste`, `readSegments`, `replaceSegments`, `write`, `insertAfter`, `isSelfWrite`, `isOwnWrite`, `isHidden` and `rewrite`. `results` provides `gone(note)`, `read(note)`, `write(note, entries)` and `writeTable(note, keys, signature, md)`. `embeds` provides `ok()` and `ensure(line, record, note?, held?, region?)`. | Every SDK call, the hidden "Jira data" and "Jira tickets" collections with lowest-GUID tie-breaking, reserved meta lines (`../thymer-todo/src/thymer.js:8,127-146`), ticket property provisioning, the Jira-ID-to-record map and the `(line, key)` link index kept current by events and `'reload'`, the body parts of a ticket record, the result region of a note, the embed child of a result line, the startup embed self-check, the orphan trash, bottom-up line deletion. |
| `refresh.js` | `blockedBy({ now, round, running, authHalt, hasToken, hasSite, siteMismatch, localCooldownUntil })` returns the first closed gate, or `null` when a round may start; `closedGate(...)` names the first closed gate of the subset that Paste shares. `refresh({ jira, store, config, session, now, reconcile })` returns `{ fetched, written, halted?, errors? }`. `upsertKeys(round, keys, level)` and `upsertNow(deps, keys, level)` fetch and upsert keys at a level (the Embed command uses the second, which takes no round lock). | The 10-minute rule, the shared round start time, when a failure starts the local and shared cooldowns (`coolDown`; the wait is `jira.js`'s `cooldownMs`), `session` updates (`issueCache`, `lastIssue`, `timeZone`, `localCooldownUntil`), watermark fingerprints, the membership of each query (key and `updated`), the level of each key, field queries per level, `400` chunk bisection, applying the plan, writing the result regions, advancing watermarks, the daily pass (`jira.reconciled`: the recheck of marked links and the orphan pass). |
| `device.js` | `readAuth()`, `writeAuth(auth)`, `clearAuth()`, `replaceAuth(expected, next)`, `identityChanged(stored, site, token, cloudId?)`, `sessionAuth(session, auth?)` | `localStorage` key `davdittrich.jira.auth`; a writer that awaited writes only over the auth it read (`replaceAuth`). Adapted from `../thymer-todo/src/device.js`. |
| `settings.js` | `openSettings(owner, panel, session)`, `cloudIdToSave(...)`, `resolveFieldEntries(text, known, stored?)` | Settings panel DOM, live template preview against `session.lastIssue` (or the sample `SAMPLE_ISSUE`, shown as `Example:`, until one is synced), the field list of each level, the query rows (JQL, level, note, form) with "Use the open note", Test connection, Clear token. Adapted from `../thymer-todo/src/settings.js`. |
| `paste.js` | `runPaste(deps, lineGuid, restarts)`, `fetchIssues(deps, auth, keys)`, `siteMismatchOf(auth, cfgSite)`; every collaborator (`store`, `auth`, `cfg`, `session`, `connect`, `setStatus`, `describe`, `schedule`, `siteMismatch`, `claimsLine`) arrives in `deps` | The paste journey: the segment scan and self-write check, which lines are eligible, a skip for a line that a line command claims, one `key in (...)` search for the keys of a line (no session cache, so a links watermark never needs clearing), negative caching of rejected tokens, the restart cap of three, and the single `replaceSegments` write plus link indexing. |
| `thymer-line-commands` (package) | `createLineCommands({ events, ui, data, plugin, workspace, write, isHidden? })` returns `{ register, claimsLine, off }` | The `!name args` syntax, the registry on `globalThis` that plugins share, the one handler that runs any plugin's command and opens the list at a lone `!`, the hidden-collection predicates that plugins register, and the rule that a command counts only while its plugin's copy is live. It writes no line: a pick calls the writer of the picked command with `expected`. It reads the command line itself through the host's `data.getLineItem`: the one SDK line call outside `store.js`, because a copy bundled in another plugin has no store. The plugin takes it as a Git dependency pinned at `v1.0.1`. |
| `plugin.js` | Thymer plugin entry | In-memory `session` state (`{ issueCache, notFound, lastIssue, timeZone, authHalt, localCooldownUntil, running }`), `siteMismatch` check, `describe(err)` error formatting, event wiring, paste handler, active-panel check (`ui.getActivePanel()`), the palette commands, the line commands `!jira`, `!jira-jql` and `!jira-table`, query setup, status bar. |

Deletion test: removing any module spreads its rules over the others or drops
its boundary.

Each rule has one owner:

| Rule | Owner |
| --- | --- |
| What an issue key or issue URL is; tokens; levels and their field lists; Jira wins; skip unchanged; the stamp; ADF and comment formatting; JQL time format; masking the token in messages | `issue.js` |
| When a round is due, what a round fetches, the level of each key in a round, watermark resets, chunk bisection, when a failure starts a cooldown, the stop before every write, when the orphan pass runs | `refresh.js` |
| Gateway, Bearer, pacing, retries, error kinds, the cancelled test (`isCancelled`), the cooldown length (`cooldownMs`) and the shared pace hold | `jira.js` |
| Where the token and per-device cloud ID live; what counts as an identity change (`identityChanged`) | `device.js` |
| Settings UI rendering | `settings.js` |
| SDK calls on collections, records and lines (except the command-line read of the package), schema provisioning, event-maintained caches, the body parts of a ticket record, the result region of a note, the embed child of a result line, what an orphan is and when its record goes | `store.js` |
| The paste journey: key scan and eligibility, negative caching, the restart cap, one write per line | `paste.js` |
| Commands (palette and line), query setup from a line command, paste debounce, active-panel trigger, status bar | `plugin.js` |
| The `!name args` line-command protocol: parse, shared registry, the `!` list | `thymer-line-commands` (package) |

Tests: `issue.js` and `refresh.js` run under `node --test`. `refresh.js` gets
a fake `jira` (fixtures recorded in probe P0.7) and a fake `store` (in-memory
maps). `jira.js` runs against a stubbed `fetch` with a fake clock. Only
`store.js` and `plugin.js` need the live Thymer gate.

### Where data lives

| Data | Where | Why |
| --- | --- | --- |
| Token | `localStorage`, per device | Never shared. Same model as `../thymer-todo/src/device.js`. |
| Cloud ID | `localStorage`, per device | Not secret. Looked up or pasted once per device. |
| Site, template, default level, fields of each level, queries `{ id, jql, level, note, form }` | Plugin configuration (shared) | Changed only in settings or by a line command. Saving it reloads the plugin on every device, so nothing that changes often goes here. |
| Stamp per ticket (hash, part hashes, level, field-list ID) | Text property `Jira hash` on the ticket record | Written last, after every part write succeeded, so a failed write is retried. |
| Round start time, watermarks, link index | Hidden "Jira data" collection | Shared through Thymer and written often. The pattern of `../thymer-todo/src/thymer.js:139-142`. Records take no meta, so values live as line meta on reserved lines (`thymer.js:8`). |
| Ticket data: one record per Jira ID (site and key), with its properties and body parts | Hidden "Jira tickets" collection (see "Ticket store") | The one source of ticket data. Notes show it through embeds. |
| Query results | A marked region at the end of the note of the query (see "Result notes") | What the user sees: one link line per ticket with an embed below it, or one table with a row per ticket. |

### Refresh cycle

Trigger: `panel.navigated` or `panel.focused` (`thymer-types.d.ts:2095`) for
a page that holds Jira data, and the command "Jira: Refresh now". `plugin.js`
checks the active page on `onLoad` and on those events using
`ui.getActivePanel()` and `panel.getActiveRecord()`. A page holds Jira data if
the link index lists it, or if it is the result note of a query. `refresh.blockedBy`
then decides (a round starts when it returns `null`): `hasToken` is true, no auth halt or `siteMismatch` is set,
`now >= (localCooldownUntil ?? 0)`, a site is saved (`hasSite`: Test connection stores a token before Save stores the site, and a round must not write links to an empty host), no round is running, and the shared round
start time is 10 minutes old or more (manual `"Jira: Refresh now"` skips only
the age check). `refresh.blockedBy` names the gate that stopped a round. A
manual run shows that gate on the status bar and opens a store that failed to
open at load. A round shows "refreshing…" while it runs (e2d).

A save whose configuration equals the stored one (both read by `readConfig`) is
not saved: it reloads no device and sets no mark, and with the same token it
cancels no round (u478).
Instead, `saveSettings` does on this device what a load does: it lifts
`authHalt`, shows the idle status and calls `checkPage`.

A save of a changed configuration runs a manual round in the next instance on the same device (0oqw) when
a query is new or changed, when site, template, level or fields differ from the
stored config, or when a round ran as the save
started, since the save cancels it. Right before `saveConfiguration`, `saveSettings` sets
`globalThis[Symbol.for("davdittrich.jira.fill")]` to the plugin guid, since a
plugin reload keeps the globals of the window. It deletes the mark when the
save fails or throws. `openOnce` takes the mark, unless a save runs in this
instance. Like "Jira: Refresh now", that round also passes a pause that another
device shared after a 429.

A Settings panel that stays open after a save belongs to the unloaded instance,
with its own store, queue of note writes and session (ikam). So `onLoad` sets
`globalThis[Symbol.for("davdittrich.jira.save." + guid)]` to a function that
calls this instance's `saveSettings`, `onUnload` deletes it only when it is still
its own, and the panel's Save calls it (or its own instance when there is none).
While a save runs, no round starts, a running round is cancelled and a second
save is refused. Accepted limits: a call already inside an instance when it is
unloaded stays there, and a reload that another device caused during the first
round ends that round.

1.  **Lock.** Write `jira.round = now` to the hidden collection. No round runs
    when that write fails. Keep the previous value for step 10. A long round
    renews the lock at the first write after each minute. A round whose lock
    another device took ends there, with an error. Other devices see the lock
    through Thymer and skip their round.
2.  **Watermarks.** Check the fingerprint `{ jql, level, note, template, site }`
    of each query and `{ template, site }` of the links. Clear a stale
    watermark, and clear the in-memory issue cache on a change of `template` or
    `site`. Before any watermarked query, call `jira.me()` once per session for
    `me.timeZone` (fallback `"UTC"`).
3.  **Membership.** A query with a blank JQL or no note is skipped. A query
    whose note is gone is reported and skipped before its first request; its
    watermark stays, so a restored note gets what changed meanwhile. A level of
    `default` resolves to the configuration level read at the start of the
    round. Per query, `search(withUpdatedFilter(jql, epoch), ["key", "updated"])`
    returns its keys and their `updated`, with `formatJqlTime(0, me.timeZone)`
    as the epoch bound (Amendment 2). At most 500 keys count, and a longer query is reported. Each
    ticket then gets a level: the highest among the queries that name it and
    the pins of its live link lines (see "Levels" and "Links"). A ticket whose
    link lines are all marked ` (not found)` adds no pin (kvl7.28). When a
    membership fails, no ticket falls below the level of its stored stamp.
4.  **Batch.** Per query, in order:
    *   `search(withUpdatedFilter(jql, since, "ORDER BY updated ASC"), fieldsFor(level, template, fields))`
        with `since` = `formatJqlTime(watermark - 2 min)`, or the epoch when the
        watermark is unset. When the lines of the query are behind (step 8),
        `since` comes from that older time. At most 500 issues come back, oldest first. A larger
        query syncs its oldest 500 first and the rest in later rounds, and the
        status bar warns while it is cut.
    *   `issue.plan` compares each issue with the stored stamp of its key and
        returns `create`, `update` or `skip`, with the body parts to redo. Only
        `create` and `update` render Markdown (`issue.toMarkdown`,
        `issue.formatComments`), and only for a part whose hash moved or that
        left the level: the part is emptied. Each goes to
        `tickets.upsert(issue, owned, rendered)`.
    *   An issue whose key a higher level owns is collected for step 5.
    *   The watermark of the query is saved right after its own writes (step 8),
        so a rate limit later in the round keeps the work.
5.  **Missing tickets.** The tickets that step 4 did not write are fetched by
    `key in (...)` at their level, in chunks of 256, and upserted through
    `upsertKeys`. They are tickets that a higher level owned, tickets with no
    record, and tickets whose stored row is stale (`issue.stale`). A refused
    chunk is recorded, the tickets of it that came before the refusal are
    upserted, and the next chunk goes on. A watermark that step 4 held
    back is saved after these writes.
    *   A record follows the key that its line names. Jira answers a moved key
        with the issue under its new key. Such an issue is not stored. When a
        completed chunk returned one, each key that the chunk omits is asked
        alone at the level, and the answer is stored under the asked key. The
        title shows the new key. No line changes its key or its URL.
6.  **Result regions.** Per query, `results.write(note, entries)` makes the
    region of the note hold exactly the membership (see "Result notes"). A
    title comes from an issue fetched in this round, else from a cached issue
    whose `updated` equals the membership value. A key with neither keeps the
    title of its line. When it has no line,
    `upsertKeys` fetches it first, so a new line shows its full title.
    A truncated
    membership keeps the lines that the note already has and deletes none. A
    query of form `table` with tickets writes one table instead (see "Result tables"). A
    note that is gone meanwhile is reported, and the round goes on. After a successful
    write, a query whose lines were behind loses its mark (step 8).
7.  **Links.** Link entries marked ` (not found)` stay out, and so do entries
    of another site than the configured one (see "Site"). The remaining keys
    are deduplicated, and keys that this round fetched are dropped. The rest go
    in `key in (<keys>)` chunks of 500 (P0.9), each at the level of its key.
    That level is the highest of the stored row and the pins, and minimal when
    there is neither. A chunk carries `AND updated >= ...` when `wm.links` is set
    and the round is not the daily pass. A key whose stored row is stale goes
    without the filter. A stored ticket that no query, pin or link names is
    asked the same way at its stamp level, with the filter, so it stays
    current. Fetched stored tickets go through the same upsert as step 4.
    *   A chunk with the filter leaves out a key whose `updated` from step 3
        is more than one minute below the bound of the filter, since the
        request would not return it (8z2w). A key without a readable
        `updated` is asked.
    *   A completed unfiltered chunk of link keys asks each key it omits with a
        bare `key = <key>` at the level of its key. A chunk of stored keys
        does so only when its reply holds an issue whose key was not asked. A
        reply (a moved issue answers under its new key) updates the old link
        and the record under the old key. No reply, or a `400`, marks a link
        ` (not found)`.
    *   When a filtered chunk returns an issue whose key was not asked and whose
        `updated` is newer than `wm.links`, the keys that the reply omitted run
        once more without the filter, as in the bullet above. That run has no
        filter, so it cannot repeat. Limit: when the old and the new key stand
        in one chunk, the reply does not show the move, and the daily pass
        updates the old key.
    *   On HTTP `400`, bisect the chunk to isolate the bad keys. Verify each
        single-key leaf with a bare `key = <key>` that asks for the field `key`
        and has no `updated >=` filter. If that also fails with `400`, call
        `lines.rewrite(...)` to append ` (not found)` to `entry.title` (when it
        is not there yet) on the line and in the link index. Otherwise abort the
        bisection and surface `bad-request`.
    *   Then `lines.rewrite(...)` runs against the map of issues this round
        fetched, by asked key, for all matching index entries.
8.  **Save watermarks.** Store each watermark as epoch ms: the largest
    `parseJiraTime(updated)` of its query, never below the start of its batch
    (thymer-jira-22s.7), and kept just below the oldest ticket
    whose write failed. A query that returns 0 issues stores nothing, since
    `now` is the clock of this device and may run ahead of Jira. A batch cut at
    500 issues advances only when its newest `updated` is past the stored
    watermark (unset counts as past). Otherwise 500 or more issues share one
    overlap window, the watermark stays and the warning says to narrow the JQL.
    The watermark is saved before the lines of a list are written. So it carries
    a mark, `jira.behind.<id>`: the time its batch started from, 0 for the
    beginning. Step 6 removes the mark. When the round stops before that, the
    next batch starts from that time again and brings the titles that the lines
    miss. A batch cut at 500 issues sets no mark, or a long query would never
    get past it. A line can then keep an old title until its ticket changes. A
    table needs no mark, because its signature differs.
    Both the query and the links watermark stop at `t0`, the start of the round,
    so a change after it lies above the next window (uxb9). The 2-minute overlap
    covers a device clock ahead by less than that; the cost is that a ticket
    changed during a round is asked once more in the next one.
    `wm.links` moves forward only, to the largest `updated` of the link keys and
    stored tickets in that map. It stays when a bisection aborted or a
    link write stayed unconfirmed.
9.  **Daily pass.** When `jira.reconciled` is unset, the first round sets it to
    its start and does nothing more here. Once a day, when `jira.reconciled` is
    24 hours old, the round has three tasks. The `reconcile` flag marks that
    round.
    *   It rechecks only the links of the configured site that are marked
        ` (not found)`, with `fieldsFor("minimal", ...)` and the bisection of
        step 7. A leaf that is still missing keeps its mark. For any key that
        returns, `lines.rewrite` restores the rendered title on the line and in
        the index. A link that step 7 marked in the same round is not asked
        again.
    *   It writes `jira.reconciled = now`. A failed link rewrite is retried the
        next day.
    *   It runs the orphan pass (see "Orphan pass"), unless a link bisection
        aborted.

    No query is swept: a ticket that left a query leaves its note at step 6.
10. **Errors.** On error, leave any unwritten watermark unchanged. A `400`,
    `403` or `404` for one query is isolated: record it for the status bar, keep
    that watermark, and continue with the other queries and the links. A
    message about one query names it as `query "JQL"` (line breaks folded to
    spaces, cut to 40 characters with an ellipsis), never by its id: also an
    error of Jira or of a note write, at the end as `(query "JQL")`. An error
    of a by-key chunk that several queries share names none. A round with more
    than one error shows the last and `(and N more)`. Every
    write of `jira.round` below happens only while the stored value is still
    this round's, so another device's lock stays.
    *   `auth` (`401`): restore the previous `jira.round` of step 1 and return
        `halted: "auth"`.
    *   `network` or `invalid-reply`: restore the previous `jira.round` and set
        a local in-memory cooldown of 60 s (`localCooldownUntil`).
    *   `rate` or `server`: write a shared `jira.round` cooldown between 60 s and
        600 s that honours `Retry-After`.
    *   `cancelled` (Clear token, a configuration save or unload): stop before the next write, restore
        the previous `jira.round`, set no cooldown and leave the status line
        unchanged.

### Paste (G1)

1.  `lineitem.created`, and `lineitem.updated` that carries segments, with `source.isLocal`
    (`thymer-types.d.ts:1851`, `../thymer-languagetool/docs/probe-results.md:100-101`)
    give the changed line. Return early when `!auth?.token || siteMismatch || session.authHalt || now < session.localCooldownUntil`.
    Ignore the lines of the hidden collections of the plugin and the lines
    inside the plugin region of a record (`store.lines.eligibleForPaste`). Ignore
    a line whose text is a registered line command (`claimsLine`): it waits for
    its Enter. `runPaste` asks `claimsLine` again on the fresh line before it
    writes, so a command that registers during the fetch keeps its line. The Paste handler skips
    `linkobj` segments while `issue.keysOf` parses `text`, `link`, and `linkobj`
    segments, finding all issue keys in `text` segments and issue URLs in
    `link` segments of the configured site (skipping URL matches when `site` is
    empty).
2.  Wait until the line has not changed for 1.5 s. Read the segments again. If
    they changed, start over.
3.  Fetch all matched keys on the line first, in one `key in (...)` search (a
    bare `key = <KEY>` for one key) with the minimal fields of the configured
    field sets. Bare tokens that `session.notFound` holds are dropped before any
    read. Set `session.authHalt` on `401`. Bisect a `400` or `404` on several
    keys. A single bare-text match that Jira rejects (for example `UTF-8`)
    is ignored and negative-cached for `NOT_FOUND_TTL_MS` (10 minutes). For
    `rate`, `server`, `network` and `forbidden` errors, update the status bar and
    set `session.localCooldownUntil`. Once all keys resolve, re-read the
    segments of the line once. If they changed during the requests, abort and restart
    (`../thymer-languagetool/docs/probe-results.md:143`). Replace every matching
    `link` segment whole with `linkobj` and split every matching `text` segment
    at `[start, end]` into non-empty `[prefix, linkobj, suffix]` segments in one
    `replaceSegments` call (suppressing Paste's own `setSegments` write from
    re-triggering Paste or setting `recentlyEdited`), and add `(line, key)` to
    the link index (see "Links").
4.  Thymer pastes a copied link as broken Markdown: `[title](` ends a `text`
    segment, and the next segment is a `link` whose text is the URL, `)` and what
    followed. `issue.copiedLinks` turns the pair into one `link` segment when the
    URL is an issue of the site and the title holds its key as a bare key. The
    text after the `)` stays. The link then converts as above. A copied link
    whose key Jira did not answer stays as it is. Known limits:
    - A title with a lone bracket is not repaired.
    - A title that Thymer parses into more than one segment is not repaired.
    - A title from a template without the key is not repaired.
    - A title written by hand that holds its own key gets the template title.

### Links (D1: `linkobj` in the line)

*   **Shape.** A link is one segment:
    `{ type: "linkobj", text: { link: "https://<site>/browse/PROJ-123", title: "<rendered>" } }`
    (`thymer-types.d.ts:2651`). A click opens Jira. The URL carries the key,
    so the line needs no meta stamp. `issue.keysOf` reads the key back from
    the URL.
*   **Link index.** In the hidden collection: `(line GUID, key)` to
    `{ page GUID, last written title, off?, level?, site? }`, so multiple links on one line never
    collide. It finds every link and every page with Jira data without scanning
    lines, and it tells a user edit from a stale title. An entry whose key is
    not one whole issue key (`isIssueKey` in `issue.js`) stays out of the
    index, because refresh puts index keys into JQL unquoted. `store.js` loads it on
    start, keeps its in-memory map current across devices via
    `lineitem.created`, `lineitem.updated`, `lineitem.deleted`, and
    `lineitem.undeleted` scoped to `"Jira data"`, prunes entries from `"links"`
    on `isLocal` `lineitem.deleted` (`{ collection: '*' }`), on `isLocal`
    `lineitem.updated` when a tracked `linkobj` key disappears from the line, on
    `isLocal` `record.updated` with `ev.trashed === true` (for indexed entries
    on that page; an entry detached by a user title edit is kept as `off` and
    survives line-delete and trash pruning), or when a line no longer resolves, re-indexes `linkobj`
    segments for the configured `site` on `isLocal` `lineitem.undeleted`
    (`{ collection: '*' }`) and on `isLocal` `record.updated` with
    `ev.trashed === false` (the lines of `record.getLineItems(false)` that carry
    the record, outside
    the plugin's own region) outside the hidden collections of the plugin
    (clearing `wm.links` when either re-indexes entries; an undeleted line is not
    readable when its event fires, so the store polls for it for 3 s), and rebuilds both the
    link index and the Jira-ID-to-record map on `'reload'` (`thymer-types.d.ts:964-970`)
    and when a lower-guid `"Jira data"` collection appears (`collection.created` or `collection.updated`). `state` (`jira.round`,
    watermarks, `jira.reconciled`) is read live from the `"state"` record in
    `"Jira data"`.
*   **Pins (kvl7.21).** `!jira KEY LEVEL` stores that level in the index entry
    of its link line. While the entry exists, the level of that key in a round
    is never below the pin (see "Levels"). The pins of detached entries count
    too. A pin ends with its line: a deleted line removes its entry, or the pin
    of a detached entry.
*   **Moved links (0ya8).** Enter and Backspace can move a link to another
    line. On an `isLocal` `lineitem.updated`, `store.js` indexes a `linkobj` of
    the configured `site` on an untracked line when an entry that is not `off`
    has the same key and title. It takes the entry dropped in the last 1.5 s
    first, then a live one, and keeps its pin. A link the user titled by hand
    and a link in a plugin region stay out. Refresh reads the index again
    before it rewrites links. Known limits: joining a pinned link onto a line
    that has the same key loses the pin. The pin of an `off` entry ends when
    its line splits.
*   **Site (kvl7.29).** Each entry records the host that its link points at. A
    pin counts only when that host is the configured site. An entry without a
    host, made before this rule, counts on every site. A local edit that points
    a tracked link at another host moves its entry and pin off the configured
    site, and an edit back restores them. A round and the daily recheck ask no
    key of an entry of another site. Known limit: a link without a pin that the
    user pointed at the new site before this rule keeps the old site until the
    line is edited or pasted again.
*   **Marked links (kvl7.28).** A key whose link lines are all marked
    ` (not found)` adds no pin to a round. The daily pass rechecks it, and a
    round does not fetch it by key. The pin stays.
*   **Paste.** Covered in "Paste" above. A paste always fetches its keys, and
    it never clears the links watermark.
*   **Refresh write.** For each index entry whose issue changed:
    1.  Skip the line if this device saw a local edit on it in the last 1.5 s.
    2.  Read its segments. Find the `linkobj` whose URL has the key. If none is
        present, drop `(line, key)` from the link index.
    3.  If its title differs from the stored last title, the user edited it.
        Flag the entry `off` (kept while the link remains) and never touch that
        link again (thymer-jira-mot).
    4.  Otherwise replace that one segment, keep every other segment as it
        is, call `setSegments` once, and store the new title.
    5.  If the rendered title equals the current one, write nothing.
*   **Cost.** One `setSegments` per changed link. There is no line scan, and no
    request for a link whose ticket did not change.
*   **Remaining risk.** Between step 2 and step 4 a keystroke from another
    device on the same line can be lost. Thymer has no compare-and-set on
    lines. The window is one read-modify-write, and the line must be one that
    another person is typing in at that moment.

### Ticket store (G2, G3)

*   **Collection.** One hidden collection "Jira tickets" holds one record per
    ticket. Its marker is `jira_tickets`, and it stays off the sidebar and the
    command palette. A load only finds it, and the first upsert makes it. Two
    devices that make it at once resolve by the lowest GUID, and the loser
    stays. A collection with a marker is plugin data, found by marker and never
    by name. Its lines are never user lines, so Paste and the link index ignore
    them.
*   **Identity.** The text property `Jira id` holds `<site>/<key>` with the
    normalized site host. A site switch therefore makes fresh records and leaves
    the old ones alone. The property `Key` holds the bare key, and the record
    title is the summary. `Jira hash` holds the stamp. These three are the only
    properties, and every other value lives in the body parts. The map from Jira
    ID to record is built once and kept current by record events. The lowest
    GUID wins a duplicate.
*   **Body parts.** The body has three parts, top to bottom: `fields`,
    `description` and `comments`. A part starts at a marker line and runs to the
    next marker. The marker line carries the meta `jira.marker` with the name of
    the part, and its text reads "— Jira <name> (updated by the plugin) —".
    *   `fields` holds one `Name: value` line for each field of the level that
        has no place of its own.
    *   `description` holds the ADF description as Markdown.
    *   `comments` holds the comments, newest first (`formatComments`).
*   **Part writes.** A part is written only when it has Markdown or when its
    marker exists. The write inserts the new lines after the marker first. It
    then deletes the lines of that part that the first read held and a second
    read still finds there. A line that the user moved away, or wrote above the
    first marker, stays. A failed insert or delete rejects the upsert and keeps
    the old stamp, so the next round redoes the ticket.
*   **Stamp.** `Jira hash` holds five slots that a space joins: the full hash,
    the hash of the description, the hash of the comments, the level and the ID
    of the field list at that level. An empty slot stands for a body part that
    the level does not own. A ticket is skipped when the full hash is equal and
    its row is not stale. The plugin redoes a part whose own hash differs or
    that left the level: the part is emptied. So a change of status alone writes
    no body part. The stamp is written last, after every write of a part
    succeeded.
*   **Converter version.** `issue.js` holds one converter version. It is part of
    the field-list ID, so a new version makes every stored row stale once. It is
    part of a part hash only when that part holds a table, an expand, a nested
    expand, a task item or an emoji without `attrs.text`, so other bodies are
    not rewritten. The version is 3.

### Levels

*   **Fields of a level.** The fields of a level are the additions of every
    level from minimal up to it (`levelFields`). The defaults add Summary and
    Status at minimal. They add Priority, Assignee and Description at extended,
    and Comments at complete. The settings panel edits the lists. They live in
    the plugin configuration as `fields`, and `plugin.json` holds the same
    defaults. Minimal always starts with `summary`. `fieldsFor` adds the fields
    that the link template needs, and `updated`.
*   **Level of a query.** A query has the level `default`, `minimal`,
    `extended` or `complete`. The level `default` means the level of the
    configuration, read at the start of the round.
*   **Level of a ticket in a round.** A ticket takes the highest level of the
    queries that name it and of the pins of its link lines. A ticket that no
    query and no pin names keeps the level of its stored stamp. When a
    membership fails or is cut at 500 keys, a ticket never falls below the level
    its stored stamp proves.
*   **Stale rows.** A stored row is stale when it has no level (an old format),
    when it holds a lower level than the one asked for, or when the field-list
    ID of its own level differs from the list or the converter version now. A stale row is fetched again
    without the `updated` filter. The stale rule never counts a higher stored
    level as stale.

### Result notes (G2, G3)

*   **Region.** The note of a query ends with one plugin region. A marker line
    opens it: meta `jira.marker` = `results`, text "— Jira query results
    (updated by the plugin) —". The marker goes after the last top-level line
    when it is absent and the query has results. Everything above the marker is
    the user's, and the writer never reads or writes it.
*   **Result line.** One text line below the marker, with the meta `jira.rkey`
    set to the key. It holds one `linkobj` segment, `{ link:
    https://<site>/browse/<KEY>, title }`, and nothing else. The title follows
    the link template. A top-level line below the marker without `jira.rkey`, and a nested
    line, are never result lines.
*   **Exact membership each round.** After a round the region holds exactly the
    keys that the query returned, in query order. A missing key is created after
    its predecessor. A line whose title changed gets its segments through
    `replaceSegments`, which refuses when the user edited the line meanwhile. A
    misplaced line moves, and only the lines outside one longest run that is
    already in query order. A line whose key left the query, and a duplicate, go
    with their children. A delete acts on a fresh read, so a line that the user
    moved out of the region stays. A refused delete throws.
*   **Truncation rule.** A query returns at most 500 keys per round. Beyond that
    the status bar says so. The lines that the note already holds follow the
    returned keys, and the round deletes none.
*   **Removal.** A query that the user removes, replaces or moves to another
    note gets its old region emptied before the configuration is saved. After
    the save no round writes that note again: a save cancels the running round
    of this device, and the writes of one note run one after the other in
    `store.js`. Known limit: a round of another device that is in the middle of
    one insert when the configuration arrives there can leave its results in the
    note. If the save fails, the old query
    stays. The next round fills its note again with titles (kvl7.42).

### Result tables (kvl7.25)

A query of form `table` shows its tickets as one native table in the same region.

*   **Shape.** The table is a child of the first marker line, and the only table
    of the plugin in the region. A table of the user can stand there too. Its first row
    is the header. Then comes one row per ticket, in query order. The first column
    links to the ticket. The others are the fields of the query's level, without
    `description` and `comment`. `resultTable` in `issue.js` writes the GFM text
    with the cell rule of Jira tables (see "Rich text"), and
    `insertFromMarkdown` makes the table.
*   **Why the whole table is replaced.** No SDK call adds a row
    (`createLineItem` returns null for `table-row`), so a change inserts a new
    table and deletes the old one. An edit in a cell is lost, and the line GUIDs
    change.
*   **Signature.** The table line holds `jira.tablekeys` (the keys of the rows) and
    `jira.table` (the signature) as meta properties. The signature is a hash
    of the columns (ID and name), the ordered pairs of key and `updated`, the
    site and the converter version. When it is equal, exactly one table of the
    plugin stands in the region and no result line stands there, the round
    writes, fetches and renders nothing for the table. So a renamed status or
    person shows only when Jira changes `updated`.
*   **Write order.** The new table goes in. A fresh read finds it: the one
    untagged table under the marker that the note did not hold before. It gets
    its signature and keys in one write. Then the plugin's older tables and the
    result lines go through `deleteSubtrees`. A failed insert or a refused tag
    removes the new table and keeps the old one. The old signature differs from
    the wanted one, so the next round writes again. When no new table or more
    than one is found, the write stops and deletes nothing. A stop during the
    deletes leaves two tables of the plugin, and the next round repairs that.
*   **Ownership.** A table is the plugin's only when it is a child of a results
    marker and holds `jira.table` itself. Every other table is the user's and
    stays, also one that the user adds under the marker. Two devices that write
    before they see each other make one marker each. The next write then deletes
    the plugin's tables under every marker and keeps the marker lines.
*   **Known limit.** A stop of the app between the insert and the tag (4 to
    133 ms in a live probe) leaves one extra table without a tag. It counts as
    the user's, and the user can delete it. A duplicate is better than the loss of
    a user's table. A table that the user makes or pastes under the marker in
    that window can be taken for the new one.
*   **One form.** `writeTable` deletes the result lines of a list. `write`
    deletes the plugin's tables. A query without tickets goes through
    `write(note, [])`.
*   **Data.** A ticket of the rows whose issue (fetched in this round, or cached
    and current) lacks a column field is fetched by key through `upsertKeys`, at
    the highest of its own level and the query's. A field that is still missing
    is an empty cell. A ticket that Jira did not return leaves the table as it is,
    with a report. When Jira refused the fetch, the report is that refusal alone.
    A ticket that Jira omitted or refused earlier in the round is not asked again.
*   **Size.** The importer silently drops rows past 200, so a table shows at most
    199 tickets, and the status bar names how many are not shown ("at least" that
    many when the membership itself was cut). Every membership key and every key
    that `results.read` returns still goes to the orphan pass as a region key. A
    query without tickets names none.
*   **Created events.** A table write raises one local `lineitem.created` event
    per line, after the insert promise resolves. `lines.isOwnWrite(event)` names
    them for five seconds after the insert: a table, row or column line, or a
    line whose parent GUID holds a hyphen, which is a cell. `plugin.js` drops
    them, so no cell is checked as a paste and the Embed command keeps the last
    line of the user. Cell links are below the marker, so they enter no index.
    `isOwnWrite` also names the created event of a result line or of the results
    marker: its record and `afterGuid` match a place the store noted right before
    the create, within five seconds, and only once. `plugin.js` also drops an
    updated event that `isSelfWrite` names, so a title rewrite counts neither.
    Thymer sends one updated event with segments right after each created one, and
    it names only the line, so `isSelfWrite` names every line that `isOwnWrite`
    named in the last five seconds (ltg9).

### Embeds (kvl7.10, kvl7.13)

*   **Embed child.** The first child of each result line is a native embed of
    the ticket record: a `transclusion` line with `props.itemref` set to the GUID
    of the record. `embeds.ensure` keeps exactly one such child for the ticket of
    the line. It creates a missing one before it deletes anything. A duplicate
    goes, and so does a child that embeds another ticket record. Every other
    child stays, a transclusion of a record that is no ticket too. A new result
    line gets its embed in the same write. The same function writes the embed of
    the command Embed ticket… and of `!jira`.
*   **Minimal shows no card.** `showsCard(level)` in `issue.js` is the one level
    rule: false at minimal only. A target that resolves to minimal passes
    `recordGuid: null` for every entry, and `embeds.ensure(line, null)` deletes
    the ticket embeds of the line, keeps every other child and creates
    nothing. `results.write` passes its own read of the note, so an embed write
    costs no further read. An entry with
    no `recordGuid` (`undefined`) leaves the children alone. The hidden ticket
    record is still written and refreshed at minimal: link titles and the link
    index need it. `embedTicket` and `!jira` write no embed, and give no "embeds are
    off" notice, when the effective level (the pin or the config default) is
    minimal. A link line written earlier keeps its embed; no round revisits it.
*   **Why a native embed.** A `ref` segment does not render as a transclusion
    (row "kvl7 embeds of a record in a hidden collection"). Thymer builds its
    own embeds with `props.itemref`, and such an embed shows the whole record
    (row "kvl7 native embed of a hidden record via `props.itemref`").
*   **Startup self-check.** `props.itemref` is not in the SDK types, so every
    load tests it. `openStore` creates one `transclusion` line with an `itemref`
    in the hidden state record. It reads the line back fresh (once more after
    750 ms when the first read misses) and deletes it by its GUID. A pass turns
    embeds on. Any null, throw or mismatch turns embeds off for the session. The
    status bar then says that embeds are off on this device and that notes show
    links only. Result lines and link lines are still written, and an embed
    written earlier stays. A crash between the create and the delete leaves one
    check line in the hidden state record (a known shortcut).
*   **Embedded lines are foreign.** A read of a note also lists the lines of the
    records that it embeds. `pluginRegion` drops every line of another record
    and every line below a transclusion line. So the region writes, the paste
    check and the re-index never take an embedded line for an own line (kvl7.13).

### Orphan pass (kvl7.9)

*   **When.** In the daily pass only, after the baseline of the day. It runs
    when every query's region was read and written, the links were fetched
    whole, and the round lock is still this round's.
*   **Orphan.** A ticket record is an orphan when no link-index entry names its
    key (detached entries and entries of any site count), no result region read
    in this round holds the key, and no upsert of this round for a membership (a query or a pin) touched it
    (an upsert by the hidden-store refresh does not count: it names nothing).
*   **Grace and cap.** A record goes only when it was an orphan in the previous
    pass too. A reload restarts that count. One pass trashes at most 10 records,
    one at a time.
*   **Gates before each trash.** The round lock is still this round's, the link
    index is settled (no rebuild and no reload runs), and the key is still
    unnamed. The record has no back reference of kind `line`. A `ref` segment and
    an embed in any live note both list as `line`, so any note that links to or
    embeds the record vetoes the trash. An unreadable answer vetoes it too.
*   **Result.** A trash counts when the `record.updated` event takes the ID out of
    the map. A trash with no event stays a candidate for the next pass. An
    untrash puts the ID back. A throwing trash is reported and ends the batch.

### Commands (kvl7.14, kvl7.15, kvl7.18, kvl7.24)

The palette commands carry the label prefix "Jira: ". The line commands start
with "!".

*   **Embed ticket….** A list of the known tickets opens where the user edited
    last in the active note. When the note shows exactly one ticket, that
    ticket comes first. An empty line is filled, and any other line gets a
    sibling below it. A line to fill that changed since the list opened, or since
    the Enter of `!jira`, stays, with the status line "Jira: the line changed
    meanwhile; run the command again." A pick runs `embedTicket`, which checks
    every gate before any write: an issue key, a configured site and an eligible line. The ticket
    is fetched once through `upsertNow`, at the highest of the pinned or default
    level and the stored level, when no other request runs and the gates are open; "Jira: fetching KEY…" shows
    while Jira answers. An unchanged issue costs no write. When
    the fetch cannot run or fails, the command uses the record and the cached
    issue, if both exist and the level is not stale. Else it stops with one
    status line that gives the reason: "Jira: busy with another request — run the
    command again in a moment.", the line of the closed gate as a manual Refresh
    now shows it, "Jira: KEY was not found — check the key and that your token may
    see it." (no issue, 400 or 404; a key that nothing is stored for leaves the
    icon as it was), "Jira: KEY could not be stored." with the
    write error, or the text of the Jira error. An auth failure halts and stops. Then the plugin writes
    the link with `resultSegments`. The title is always `linkTitle` of the
    cached issue; the command never writes a made-up title. An embed costs one
    Jira request. The fetch takes no round lock, so it stops no round of another
    device, and a rate limit that it meets pauses this device only. Known limit:
    another device can trash a record that was an orphan in two passes while Embed
    updates it. The next Embed makes the record again. The plugin adds the link to the link index and adds
    its embed. Once the link is indexed, "Jira: KEY embedded." shows, or, after a
    fetch that could not run or failed, "Jira: KEY embedded from stored data —
    REASON"; a message of the embed steps replaces it. A link that cannot be indexed gives "Jira: the
    link was written but will not update — delete the line and try again.", and
    Paste says "Jira: N link(s) were written but will not update — delete them and
    paste again." The SDK gives a dropdown no read of its search text, so a ticket
    that is not stored yet goes in through `!jira`.
*   **Peek ticket.** The command opens the record of the ticket of the active
    note in a split panel beside the note. The note stays in its own panel. The
    ticket is the one distinct key among the link-index entries of the note and
    the keys of its results (lines or table). Zero or several keys, a missing record or a missing panel
    give one status line and open nothing.
*   **Line-command protocol** (the package `thymer-line-commands`). A line whose
    whole text is `!name args`, ended with Enter, runs the command `name`.
    *   The package is a Git dependency in `devDependencies`, pinned at
        `v1.0.1`. The plugin commits a project `.npmrc` that holds
        `allow-git=root`, because npm 12 refuses Git dependencies by default.
        The build bundles the package into `dist/plugin.js`.
    *   The package keeps one registry on `globalThis` under
        `Symbol.for("thymer.lineCommands")`, so every plugin that bundles it
        shares one namespace. Each copy keeps a small frozen part that joins the
        registry. One shared handler, the code of the newest copy, runs any
        plugin's command. A name that another plugin holds is refused, and the
        plugin shows one status line.
    *   A line that holds only `!`, ended with Enter, lists every live command of
        every plugin in a dropdown. The handler opens the list, not the plugin
        with the highest version. A pick writes `!name` through the writer of the
        picked command and passes `expected`, so a line that changed while the
        list was open stays as the user left it.
    *   A command fires on the local `lineitem.created` event of the Enter. The
        line is read fresh, so a pause while typing never fires, and a line that
        already ran reads as its link and never runs twice. `claimsLine(segments)`
        lets Paste leave such a line alone, and Paste asks it again before it
        writes.
    *   A plugin passes `isHidden(collectionGuid)`; the registry keeps one
        predicate per plugin, and `off` removes it. The handler skips a created
        event whose collection any registered predicate claims, before it reads
        the line, so a line a plugin writes into its own records never runs a
        command or opens the list.
    *   The package has no runtime dependency and writes no line. The plugin
        passes its workspace guid and the writer `store.lines.write`. The writer
        refuses a line of a plugin record or region, and it compares against
        `expected` when given.
    *   A plugin that unloads without `off()` leaves its commands in the
        registry. They stay until a reload of that plugin or of the window
        replaces them. The Jira commands and writer return at once after unload.
*   **`!jira KEY [minimal|extended|complete]`.** With the key alone, the ticket
    embeds at the default level and sets no pin (no card at minimal). With a level, the ticket pins
    that level (see "Links"), and a stored row of a lower level is fetched again
    at it. The line becomes the link line, as in Embed ticket…. The word may be
    any non-empty prefix of a name (`m`, `e`, `c`, `ext`); `levelFromWord` in
    `src/issue.js` owns the match and the full name goes on. The key is put in
    capitals first, so `abc-1` embeds `ABC-1`. Any other shape
    gives one status line and writes nothing.
*   **`!jira-jql [level] <JQL>`.** The first word is the level only when it is a
    query level or a prefix of one (`d`, `m`, `e`, `c`), so a JQL that ends in a
    level word keeps it. A JQL whose first word is such a prefix reads as a
    level; real JQL has an operator after its first word. The line becomes
    one `code` segment `jira-jql <args>`, so the command never fires again and
    Paste never converts it. A line
    that changed after Enter stays, and no query is saved. The query is saved as the target of that note: one
    query per note. A repeat replaces the query and keeps its `id`, and another
    note adds a query. The save reloads every device. The device that saved
    runs a round at once; the others follow the page check. A repeat that
    changes nothing is not saved and reloads no device.
    When the save fails, the line gets the typed command back, unless it was
    edited meanwhile. A line of a plugin record or region is refused. A missing
    JQL gives one status line and no save.
*   **`!jira-table [level] <JQL>`.** The same steps and the same parser as
    `!jira-jql`. The code segment is `jira-table <args>`, and the query is saved
    with form `table` (see "Result tables"). A change of the form alone clears the
    region too. `insertFromMarkdown` writes a native table since Thymer 0.0.24
    (probe row "pzyi native table through `insertFromMarkdown`"). There is no
    pipe-text or ASCII-box fallback.

### Rich text (D2: own ADF-to-Markdown converter)

Jira returns descriptions and comments as Atlassian Document Format (ADF), a
JSON tree. `issue.js` exports one more pure function, `toMarkdown(adf, tables = true)`, and
`store.js` writes the result with `insertFromMarkdown`
(`thymer-types.d.ts:3494`).

*   **Convert only what changed.** One record hash covers every owned value,
    the raw ADF JSON included, and one hash for each body part. An unchanged
    ticket is never converted and never written. A changed ticket converts and
    rewrites only the body parts whose hash moved or that left the level: the
    part is emptied.
*   **One walk.** A single recursive pass converts the tree with no dependency
    and no intermediate tree.
*   **Node table.** One lookup table owns the mapping:

    | ADF node | Markdown |
    | --- | --- |
    | `paragraph`, `hardBreak`, `heading` (1-6), `rule` | paragraph, line break, `#`…`######`, `---` |
    | `bulletList`, `orderedList`, `listItem` | `-`, `1.`, nested by two spaces per level (thymer-jira-kvt; the importer's width) |
    | `codeBlock`, `blockquote` | fenced block with the language, `>`; code inside a quote is not quoted, and a list item that opens with code gets a zero-width first line (the importer reads no other form) |
    | `text` with marks `strong`, `em`, `code`, `strike`, `link` | one style per run of neighbouring text, since a Thymer segment holds one: backticks, else `[text](href)`, else `**`, else `_` (Thymer reads `_` mid-word and next to `**`); strike shows as plain text |
    | `mention`, `emoji`, `status` | their `attrs.text`; an `emoji` without it, its `attrs.shortName` |
    | `expand`, `nestedExpand` | the title in bold as a paragraph, when there is one, then the children |
    | `taskItem` | `☑` (state `DONE`) or `☐` and a space before the children; never `[ ]`, which would make a Thymer task |
    | `date` | UTC `YYYY-MM-DD` from `attrs.timestamp` (epoch ms) |
    | `inlineCard`, `blockCard` | `[url](url)` |
    | `table` | a GFM table, see "Tables"; `[table: see Jira]` in a field value |
    | `media`, `mediaGroup`, `mediaSingle` | `[attachment: see Jira]` (once per `mediaSingle`) |
    | any other node | its text children, or `[see Jira]` if it has none |

*   **Tables.** `insertFromMarkdown` writes a GFM table as a native table. The
    first row is the header, because Thymer always shades row one. `colspan`
    adds empty cells after the cell. `rowspan` adds an empty cell at that column
    in each row that it covers. A short row gets empty cells at its end. The
    Jira row-number column is not shown. A field value is one line, so a table
    there stays a pointer.
*   **Cells.** A cell is one line: the inline text of each of its text blocks,
    in order, joined with " / ". A line break becomes " / " too. Lists, code
    blocks and paragraphs lose their block syntax. An empty heading, an empty code
    block and a rule give no text. Any other node without text keeps its pointer. The cell gets the line-start escapes of block text, so a cell
    of dashes is no delimiter row. A pipe in inline code is written `\|`, and
    the backslashes before it are doubled; the importer halves them again. A
    pipe in a link target is `%7C`.
*   **Escaping.** Text is escaped for Markdown once, in the `text` handler
    (skipping escaping for `text` nodes with a `code` mark and inside
    `codeBlock`s). A trailing `!` is escaped too, so a following link never
    forms an image. Block text (a paragraph, a heading, a
    fallback) drops its leading indent and escapes a leading `-`, `+`, `=` or
    list number on every line, so it never turns into a list, a setext heading,
    a thematic break or an indented code block. Field values and field names
    are escaped the same way. A `codeBlock` out-fences any
    inner fence line, including one indented by up to 3 spaces.
*   **Size cap.** Output stops so the total (including any closing code fence
    ` ``` ` and `… [truncated, see Jira]`) stays within 10,000 characters.
    When an open fence's opener and close do not both fit, the cut falls
    before that block and no close is added.
    A cut never leaves a partial table row. It goes back to the last full row,
    and before the table when no data row fits. This rule does not apply inside
    an open code fence. A blank line separates a table from the note.
*   **Row cap.** The importer keeps 200 rows of a table, the header included. A
    longer table gets 200 rows, a blank line and `… [truncated, see Jira]`.
*   **Tests.** Fixtures recorded in probe P0.7 (real issues with tables,
    mentions, code and media). Each row of the node table has one test. An
    unknown node type has one test.

### Errors

`jira.js` maps each reply to one `kind` (adapted from
`../thymer-todo/src/vikunja.js:393-471`): `auth` (401), `forbidden` (403),
`missing` (404), `bad-request` (400, 413, 414), `rate` (429, with `Retry-After`),
`server` (5xx), `network` (fetch threw), `invalid-reply` (any other 4xx, not JSON, a search
page without an `issues` array or with an issue without a key, or a
`/myself` reply without `accountId`),
`cloud-id` (`tenant_info` lookup failed, or a cloud ID of `.` or `..`). `plugin.js` shows the class as one status bar
message (`addStatusBarItem`, `thymer-types.d.ts:4435`) with the action that
fixes it. The message shows in the label for 8 seconds, then only the icon stays; the tooltip keeps the full text. `authHalt` is per-device in-memory state: an `auth` failure halts all
refreshes until a new token, site or cloud ID is stored, the token passes
`Test connection` again, or a Save leaves the configuration unchanged. The session remembers the auth it last used, and
`sessionAuth` compares it at each read for a call or a gate: a change resets the
halt, the time zone, the cached issues and the not-found keys, also when the
Settings panel of an old instance stored it. Accepted limit: the same token that
passes again after a single 401, tested in a panel of an old instance, stays
blocked until the next reload or a Save that changes nothing. No error path writes to a record or a link.

### Security

*   The token lives only in `localStorage` and in the `Authorization` header.
    `jira.js` pins the origin `https://api.atlassian.com`, sets
    `redirect: "error"`, and rejects a reply from another origin
    (`../thymer-todo/src/vikunja.js:415,424`). Error messages pass through
    `issue.redact(text, token)`. A gateway message is redacted before it is
    cut to 200 characters, so a cut cannot keep a token prefix.
*   Requests are GETs to the read endpoints `/myself`, `/field`, `/search/jql`
    and `/issue/<key>/comment`, and to the unauthenticated `tenant_info` on the
    site host. All five read only. POST is not used: Atlassian blocks
    browser-UA POSTs with 403 "XSRF check failed" (2026-12-15 amendment).
*   The README states that any plugin in the workspace can read the token.

## Risks and Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Undocumented gateway Bearer route changes | All Jira calls fail | Verify in Stage 0; fallback is a self-hosted relay (Alternative D) |
| Hostile workspace plugin reads `localStorage` | Token disclosure | README warns of trust boundary; `Clear token` command removes it |
| Concurrent edit on a linked line | Remote keystroke lost during `setSegments` | Skip lines edited locally in last 1.5 s; write only when title changed |
| First-run concurrent collection/record creation | Duplicate hidden collections or ticket rows | Lowest-GUID tie-breaker (`thymer.js:127-134`) and Jira ID deduplication |
| Deleted key in `key in (...)` or large ADF | HTTP `400` fails batch or large note stalls sync | Bisect `400` link chunks; 10,000-character Markdown cap |
| Broad JQL query matches thousands of issues | Rate-limit exhaustion and huge Thymer sync | Cap each query at 500 issues per round, oldest first, and show a status-bar warning until the rest arrive in later rounds |
| Moved Jira issue key (`OLD-1` → `NEW-2`) | Batched `key in (...)` returns only `NEW-2` | The daily pass asks `key = OLD-1` alone and updates the link from the reply. A query that returns `NEW-2` lists it, and the record of `OLD-1` goes in the orphan pass when nothing names it |
| Thymer changes the embed line (`props.itemref` is not in the SDK types) | Result lines show no embed | The startup self-check turns embeds off for the session, and notes show links only |
| The orphan pass trashes a record that a note still needs | An embed shows nothing | Two daily passes in a row, a cap of 10 per pass, and the round lock, a settled index and a back-reference veto before each trash. An untrash puts the record back |
| A plugin cannot add a single row to a native table | `!jira-table` cannot insert one ticket in place | Insert a new table, then delete the old one (probe row "pzyi native table through `insertFromMarkdown`") |

## Alternatives Considered

### Alternative A: Use or extend an existing plugin

*   **Pros**: no new code to own.
*   **Cons**: none exists. On 2026-12-15 the Thymer community directory
    ([thymer.com/plugins](https://thymer.com/plugins)) listed no Jira plugin. [riclib/thymer-synchub](https://github.com/riclib/thymer-synchub)
    lists "Jira → Issues" only under *Planned Plugins*. It also needs its own
    hub, its shared collections and its scheduler.
*   **Reason for Rejection**: nothing to use. Extending SyncHub would add its hub
    and collection model to every install, for one sync source. Only the
    README of SyncHub was read, not its code.

### Alternative B: OAuth 2.0 (3LO)

*   **Pros**: the documented way for a browser to call Jira Cloud through the
    gateway.
*   **Cons**: needs an app registered in the Atlassian developer console, and a
    token exchange.
*   **Reason for Rejection**: Rejected by author: the author can create personal
    API tokens but cannot register an app.

### Alternative C: Call the site address with an API token

*   **Pros**: the documented route for scripts. Basic auth with email and token.
*   **Cons**: `<site>.atlassian.net` sends no CORS headers (verified on
    2026-12-15), so a browser blocks the reply.
*   **Reason for Rejection**: it cannot work from a Thymer client.

### Alternative D: A relay the author hosts (for example a Cloudflare Worker)

*   **Pros**: works with every Jira flavour, Data Center and Server included,
    and every auth type. Independent of the undocumented gateway behaviour.
*   **Cons**: a server to run and secure. Every ticket and the token pass
    through it.
*   **Reason for Rejection**: not needed while the gateway accepts Bearer. It is
    the fallback if Stage 0 or a later Atlassian change breaks that route.

### Alternative E: Ship the functions in stages

*   **Pros**: an earlier option proposed links first, and another proposed
    import and sync first. Either gives a smaller first release that one failed
    probe cannot block entirely.
*   **Cons**: the user waits longer for the functions not in the first stage.
*   **Reason for Rejection**: Rejected by author: all three functions and the
    complete level ship in the first release.

### Alternative F: Link to a ticket record (D1 option B)

*   **Pros**: a `ref` with no title shows the live record title, so link refresh
    is record sync. No line rewrites, no link index.
*   **Cons**: a click opens the Thymer record, not Jira. Every pasted ticket
    adds a record. Whether a `ref` shows the live title is UNTESTED.
*   **Reason for Rejection**: Rejected by author: links stay `linkobj` segments
    that open Jira (D1 option A).

### Alternative G: Link to a ticket record with its own title (D1 option C)

*   **Pros**: the record title stays the bare summary.
*   **Cons**: it needs line rewrites as in option A, plus a record per ticket.
*   **Reason for Rejection**: Rejected by author: it has the costs of both other
    options.

### Alternative H: Jira-rendered HTML (D2 option B)

*   **Pros**: no converter code. Jira renders tables and formatting.
*   **Cons**: larger replies (HTML in addition to ADF). Images behind Jira login
    break. Output depends on `insertFromHTML`. Support for `expand` on
    `/search/jql` is UNVERIFIED.
*   **Reason for Rejection**: Rejected by author: an own ADF-to-Markdown
    converter (D2 option A) sends less data and is unit-testable.

### Alternative I: Plain text only (D2 option C)

*   **Pros**: about 15 lines of code.
*   **Cons**: lists, code blocks and links lose their structure.
*   **Reason for Rejection**: Rejected by author: D2 option A keeps structure at a
    small cost.

### Alternative J: Encrypt the token with a passphrase

*   **Pros**: a copied `localStorage` value is useless without the passphrase.
*   **Cons**: a prompt after every restart, also on mobile. A hostile plugin
    that runs while the key is in memory can still use the token.
*   **Reason for Rejection**: it does not stop the threat that remains (a
    hostile plugin in the session) and costs a prompt on every start.

### Alternative K: A polling timer

*   **Pros**: data stays fresh while Thymer sits in the background.
*   **Cons**: requests and battery use with nobody looking, multiplied by every
    device.
*   **Reason for Rejection**: refresh while Jira data is on screen, with
    "changed only" queries, covers the need at a fraction of the requests.

### Alternative L: Background refresh with a device lease

*   **Pros**: ticket data stays current wherever it is read, including search
    and views on other pages.
*   **Cons**: one round per 10 minutes of any Thymer use, with or without Jira
    on screen. The lease costs about 3 synced writes per round plus renewals.
*   **Reason for Rejection**: Rejected by author: refresh only while Jira data
    is on screen sends fewer requests and does fewer writes. The cost is that
    data read outside a page with Jira data is as old as the last round.

> **History note.** Alternatives M to Z record the options of the hidden
> ticket store (epic `thymer-jira-kvl7`, decided 2026-12-17). Alternative M is
> the first release design, and it names terms that the plugin no longer uses.

### Alternative M: One record per ticket in a collection the user picks

*   **Pros**: the user owns the records and can build views over them.
*   **Cons**: the plugin must add properties to a user collection. A ticket that
    left the query got `Jira state = no longer in query` and was never deleted.
    Comments went to one note per ticket in a hidden "Jira comments"
    collection. This was the design of the first release.
*   **Reason for Rejection**: owner decision of 2026-12-17: tickets live in one
    hidden plugin store, not in user collections. There is no migration,
    because the plugin was not in use yet and held no ticket records.

### Alternative N: Tickets inside "Jira data"

*   **Pros**: no second hidden collection.
*   **Cons**: the listeners that keep the link index current watch "Jira data".
    Every ticket write would wake them.
*   **Reason for Rejection**: the listener noise outweighs one saved collection.

### Alternative O: A query line or a filtered view over the hidden collection

*   **Pros**: the results would show in a native view.
*   **Cons**: a ticket that several queries name needs a multi-valued
    membership. Views of a hidden collection were untested.
*   **Reason for Rejection**: one result note per query, with link lines the
    plugin writes, needs only writes that a probe verified.

### Alternative P: A visible "Jira queries" collection

*   **Pros**: the results are native records that the user can sort.
*   **Cons**: it adds a visible collection that the plugin owns.
*   **Reason for Rejection**: it conflicts with the owner decision that tickets
    live only in the hidden store.

### Alternative Q: A transclusion built from a ref segment

*   **Pros**: a `ref` segment `{ guid, title }` to a hidden record renders as a
    link and survives a reload.
*   **Cons**: a `transclusion` line made with a `ref` segment stores no
    segments and shows an error about an invalid item (row
    "kvl7 embeds of a record in a hidden collection" in `docs/probe-results.md`).
*   **Reason for Rejection**: it is not renderable. A native embed with
    `props.itemref` replaces it (see "Embeds").

### Alternative R: A ref in place of the link

*   **Pros**: one segment for each result line.
*   **Cons**: it loses the click-through to Jira and needs a rewrite of the link
    index.
*   **Reason for Rejection**: the link keeps its role. The embed shows the
    record.

### Alternative S: A "details" ref beside each result line

*   **Pros**: one click opens the hidden record (row "kvl7 open a record of a
    hidden collection from a note", pass).
*   **Cons**: the content shows only after the click.
*   **Reason for Rejection**: superseded by embeds, which show the record in the
    note itself.

### Alternative T: One effective level for the whole round

*   **Pros**: one fetch level for every ticket of a round.
*   **Cons**: the stamp of a ticket that several queries share would depend on
    which queries the round ran.
*   **Reason for Rejection**: rejected by the owner. Stamps of shared tickets
    must not depend on the composition of a round. Each ticket takes the highest
    level of the queries that name it (see "Levels").

### Alternative U: Transclusion lines as link-index entries

*   **Pros**: the orphan pass would protect an embedded record through the
    index that it already reads.
*   **Cons**: it adds a second path of protection. The back-reference veto
    already covers every embed.
*   **Reason for Rejection**: not needed for orphan protection.

### Alternative V: Event-driven trashing

*   **Pros**: an orphan goes at once.
*   **Cons**: it races an undelete and a sync. One deleted note could trash
    many records.
*   **Reason for Rejection**: the daily pass with a two-pass grace avoids both
    risks.

### Alternative W: Copying ticket content into notes

*   **Pros**: it works without embeds.
*   **Cons**: it makes one copy for each ticket and note. It breaks the model of
    one record for each ticket.
*   **Reason for Rejection**: not needed after the probes showed that a note can
    open a hidden record and embed it.

### Alternative X: "Jira: Open ticket" in the same panel

*   **Pros**: one panel only.
*   **Cons**: the note leaves the view when the record opens.
*   **Reason for Rejection**: replaced by "Jira: Peek ticket", which opens the
    record in a split panel beside the note.

### Alternative Y: A typed `/jira` trigger

*   **Pros**: the "/" prefix is familiar.
*   **Cons**: "/" opens the command menu of Thymer and collides with it. A
    plugin command of the palette does not show in that menu. The probe rows
    `kvl7 typed /jira trigger line` and `kvl7 plugin commands in the slash menu`
    hold the evidence.
*   **Reason for Rejection**: line commands start with "!", which Thymer leaves
    alone (row "kvl7 trigger prefix characters"). A draft request for a slash
    menu API sits in `docs/upstream/thymer-slash-menu-api.md`.

### Alternative Z: A table of pipe text or ASCII boxes

*   **Pros**: it shows a table of tickets today.
*   **Cons**: it is plain text lines or a code block. There is no grid and no
    cell to update (row "kvl7 native table write from a plugin").
*   **Reason for Rejection**: a plugin can write a native table since Thymer
    0.0.24 (row "pzyi native table through `insertFromMarkdown`").

## Detailed Implementation Plan

> **Amendment (2026-12-15, Stage 0 results — see [probe-results.md](../probe-results.md)):**
> four binding changes to this plan, owner-approved.
> 1. **Search transport is GET `/rest/api/3/search/jql`**, not POST. Atlassian
>    answers POST with `403 XSRF check failed` for every full browser
>    User-Agent without a session (curl-bisected), and `fetch` cannot override
>    the UA; the legacy `GET /rest/api/3/search` is removed (410). Query
>    parameters: `jql`, one comma-joined `fields` parameter (repeated ones
>    clobber), `maxResults`, `nextPageToken`. Pages cap at **100 issues** even
>    when more are requested.
> 2. **Every JQL carries a restriction.** exampleco rejects unbounded queries
>    with 400, so an unset watermark uses the epoch bound
>    (`formatJqlTime(0, timeZone)`) instead of omitting `updated >= ...`.
> 3. **Link chunks are 500 keys.** P0.9 measured ≥512 accepted and 1024
>    rejected; a missing key returns 200 with the issue simply absent, so the
>    400-bisection is a safety net for malformed chunks, not the normal route
>    to ` (not found)`.
> 4. **SDK shapes confirmed live:** `createRecord` is synchronous and returns
>    the record guid; a `linkobj` segment carries `{ link, title }` in its
>    `text` value (top-level fields are dropped by `setSegments`); line items
>    from `getLineItems` expose a `segments` property, not a `getSegments`
>    method; line-item events carry `source.isLocal`.

> **Amendment (2026-12-16, code review — thymer-jira-2sy):** G1's "abort and
> restart" is bounded at three restarts per line: `runPaste` re-reads and
> restarts while the line keeps changing, but never more than
> `PASTE_RESTARTS_MAX = 3` times (src/paste.js), so continuous typing cannot
> produce an unbounded fetch loop. The conversion still converges — every
> later keystroke re-arms Paste through the debounce, starting a fresh cycle
> when typing stops.

Fixed defaults, chosen here so the build needs no further decision:

*   Plugin ID `davdittrich.jira`, name "Jira", type `global`, icon `ticket`.
*   Default template `%key% %summary% (%status%)`. Default level `minimal`.
*   Tokens: `%key%`, `%summary%`, `%status%`, `%statuscategory%`, `%assignee%`,
    `%priority%`, `%issuetype%`, `%reporter%`, `%resolution%`, `%fixversion%`.
    Case-insensitive. An empty field renders as nothing. An unknown token
    renders as itself, and settings shows a warning on save.
*   Timing: a round may start when the last one is 10 minutes old. The overlap
    of a watermark is 2 minutes. The daily pass runs every 24 hours. A paste
    waits 1.5 s of editor idle. A description or comment part holds at most
    10,000 characters.

Stage 0 runs before any file under `src/` is written. A failed probe stops the
build and returns to this design.

### Phasing and Checkpoints

1.  **Stage 0 (Probes)**: `probes/stage0.js`, `docs/probe-results.md`. Gate:
    P0.1–P0.9 pass on web and desktop (P0.1 optional if pasted `cloudId` works).
2.  **Phase 1 (Scaffold & Pure Core)**: `package.json`, `package-lock.json`,
    `dev.js`, `jsconfig.json`, `docs/reference/thymer-types.d.ts`,
    `plugin.json`, `thymer-plugin.json`, `src/issue.js`, `test/issue.test.js`,
    `test/fixtures/*.json`. Gate: `npm test` and `npx tsc -p jsconfig.json --noEmit`
    pass.
3.  **Phase 2 (Gateway Client & Device Auth)**: `src/jira.js`, `src/device.js`,
    `test/jira.test.js`. Gate: `npm test` and `npx tsc -p jsconfig.json --noEmit` pass.
4.  **Phase 3 (Refresh Orchestration)**: `src/refresh.js`, `test/fakes.js`,
    `test/refresh.test.js`. Gate: `npm test` and `npx tsc -p jsconfig.json --noEmit`
    pass.
5.  **Phase 4 (SDK Store, UI & Release Gate)**: `src/store.js`,
    `src/settings.js`, `plugin.js`, `dist/plugin.js`, `scripts/live-gate.mjs`,
    `README.md`, `LICENSE`, `.gitignore`. Gate: `npm run build`, `npm run check`,
    `node scripts/live-gate.mjs`, and manual CUJ 1–7 run.
6.  **Phase 5 (Hidden ticket store, epic `thymer-jira-kvl7`)**: the changes to
    `src/store.js`, `src/refresh.js`, `src/issue.js`, `src/settings.js`,
    `plugin.js` and `plugin.json`, with their tests, plus the new
    shared package `thymer-line-commands`. Gate: `npm test` and
    `npm run check`, then `scripts/check-complete.sh` for the live rows. The
    table lists what each slice delivered and where its tests are.

    | Slice | What it delivers | Tests |
    | --- | --- | --- |
    | kvl7.6 | A query carries a note; "Use the open note"; the page check counts result notes | `plugin.test.js`, `settings.test.js` |
    | kvl7.7, kvl7.26 | The result region writer and its change count | `store.test.js` |
    | kvl7.8 | The round rewired to the ticket store: membership, batch, by-key upsert, result regions | `refresh.test.js` |
    | kvl7.9 | The daily orphan pass | `store.test.js`, `refresh.test.js` |
    | kvl7.10, kvl7.27 | The embed of the ticket record below each result line, with the startup self-check | `store.test.js` |
    | kvl7.13 | Embedded lines stay out of the plugin region of a note | `store.test.js` |
    | kvl7.14 | The command "Jira: Embed ticket…" | `plugin.test.js`, `refresh.test.js` |
    | kvl7.15 | The command "Jira: Peek ticket" | `plugin.test.js` |
    | kvl7.18 | The line-command protocol and `!jira KEY [level]` | the package tests, `plugin.test.js`, `paste.test.js` |
    | kvl7.20 | Every collection with a marker is plugin data, also one made later | `store.test.js` |
    | kvl7.21 | The pinned level of a link line | `store.test.js`, `refresh.test.js` |
    | kvl7.22 | The editable fields of each level, and the stamp that records them | `issue.test.js`, `settings.test.js`, `refresh.test.js`, `jira.test.js` |
    | kvl7.24 | The line command `!jira-jql` | `plugin.test.js` |
    | kvl7.28 | A pinned key whose link lines are all marked not found is not fetched every round | `refresh.test.js` |
    | kvl7.29 | Each index entry records the site of its link, and a pin counts only on the configured site | `store.test.js` |
    | kvl7.30 | A stored query without an ID gets the same ID on every read | `plugin.test.js`, `settings.test.js` |
    | kvl7.23 | The probe that a plugin could not write a native table then; row "pzyi" supersedes it | `docs/probe-results.md` (probe row) |
    | kvl7.25 | The line command `!jira-table`, the form of a query and the table writer | `issue.test.js`, `store.test.js`, `refresh.test.js`, `plugin.test.js`, `settings.test.js` |

### Target Files to Create/Modify

#### 1. `probes/stage0.js` (Create)

*   **Type / Scope**: throwaway global plugin, pasted into Thymer by hand. Not
    bundled, not shipped.
*   **Proposed Changes**: reads `JSON.parse(localStorage.getItem("davdittrich.jira.auth"))`
    (`{ site, token, cloudId }`) and never prints `token`. One command per
    probe P0.1–P0.9, each printing pass/fail, status, headers, and timing:
    *   **P0.1**: `GET https://<site>/_edge/tenant_info` from Thymer origins
        (web, desktop, mobile). Failure is non-blocking if pasted `cloudId`
        works (G7).
    *   **P0.2**: `GET /myself` with Bearer (valid and bad token expecting `401`
        with readable `Retry-After` and `X-RateLimit-*`).
    *   **P0.3**: `POST /search/jql` with `nextPageToken` paging across two
        pages, `fields=`, `fields=["key"]`, `comment` field cap check, and
        `updated >= "YYYY-MM-DD HH:mm"` in `myself.timeZone`.
    *   **P0.4**: SDK runtime checks (`fetch`, `AbortSignal.timeout`,
        `localStorage`, CSP, fetch after 60 s background).
    *   **P0.5**: Rate limit probe (20 sequential requests; record `429` and
        `Retry-After`).
    *   **P0.6**: Token scope check across search/issue endpoints (`403` vs
        `200`).
    *   **P0.7**: Download raw JSON of 3–5 real issues (tables, mentions, code,
        media, comments) for test fixtures.
    *   **P0.8**: SDK write surface in a scratch collection (created and
        deleted): `linkobj` segment read/write, `record.prop("title")?.set(...)`,
        `collection.saveConfiguration()` adding a choice option and setting its
        choice ID, `url` and `record` (`filter_colguid`) property provisioning
        and writes, `ev.trashed` (`PluginEventRecord`) / `getAllRecords()`
        behavior when a record is trashed, bottom-up child deletion after
        `insertFromMarkdown`, `panel.navigated`/`panel.focused` with
        `ui.getActivePanel()`, and a refresh write outside the 1 s overwrite
        window.
    *   **P0.9**: Longest `key in (...)` clause `/search/jql` accepts (doubling
        until failure), plus `key in (VALID-1, MISSING-99999)` `400` check.

#### 2. `docs/probe-results.md` (Create)

*   **Type / Scope**: evidence record.
*   **Proposed Changes**: one row per probe and client: date, result, observed
    output. Same table form as `../thymer-languagetool/docs/probe-results.md`.
    It also records the answers to Q1: comment cap in search, page size with
    fields, and the rate limit.

#### 3. `package.json` (Create)

*   **Type / Scope**: build configuration.
*   **Proposed Changes**: the scripts of `../thymer-languagetool/package.json`
    (`dev`, `build`, `test`, `check`) and its four dev dependencies at the same
    versions (`esbuild`, `typescript`, `@types/node`, `chrome-remote-interface`).
    No runtime dependency. `engines.node >= 24.3`.

#### 4. `package-lock.json` (Create, generated)

*   **Type / Scope**: lock file from `npm install`.
*   **Proposed Changes**: pins the dev dependencies.

#### 5. `dev.js` (Create, copied)

*   **Type / Scope**: build and hot-reload script.
*   **Proposed Changes**: copied from `../thymer-languagetool/dev.js`
    unchanged. Bundles `plugin.js` into `dist/plugin.js`. `--check` fails when
    the committed bundle is stale.

#### 6. `jsconfig.json` (Create, copied)

*   **Type / Scope**: type check configuration.
*   **Proposed Changes**: copied from `../thymer-languagetool/jsconfig.json`
    (strict `checkJs` over `plugin.js`, `src/`, `test/` and the SDK types).

#### 7. `docs/reference/thymer-types.d.ts` (Create, copied)

*   **Type / Scope**: SDK types for the type check.
*   **Proposed Changes**: copied from `../thymer-languagetool/docs/reference/`.
    Line numbers cited in this design refer to that copy.

#### 8. `plugin.json` (Create)

*   **Type / Scope**: Thymer plugin configuration (shared).
*   **Proposed Changes**: `ver: 1`, name, icon, description, and
    `custom: { site: "", template: "%key% %summary% (%status%)", level: "minimal", targets: [], fields: { minimal, extended, complete } }`.
    The field sets are the defaults of `DEFAULT_FIELDS`, and a test keeps both
    equal. A query is `{ id, jql, level, note, form }`. `level` takes `default`,
    `minimal`, `extended` or `complete`. `note` holds the GUID of the note that
    gets the results. `form` takes `list` (the default) or `table`. A random string made when the query is
    added becomes its `id`, so a watermark survives harmless edits such as a
    note rename. `store.js` persists a `{ jql, level, note, template, site }`
    fingerprint, so `refresh.js` resets the watermark of that query when one of
    them changes. No secret is ever stored here.

#### 9. `thymer-plugin.json` (Create)

*   **Type / Scope**: install-from-URL manifest.
*   **Proposed Changes**: as `../thymer-languagetool/thymer-plugin.json`, with
    `id: "davdittrich.jira"`, `name: "Jira"`, `type: "global"`, `description`,
    `version: "0.3.0"`, and `files: { config: "plugin.json", js: "dist/plugin.js" }`.
    No CSS file.

#### 10. `src/jira.js` (Create)

*   **Type / Scope**: Jira gateway client.
*   **Proposed Changes**:
    *   `async connect({ site, token, cloudId, fetch, now, sleep })` normalizes
        `site` via `issue.normalizeSite(site)` and returns
        `Promise<{ cloudId, cancelled(), me(), fields(), search(jql, fields, opts?) }>`.
    *   Cloud ID: use the given one. Otherwise
        `GET https://<site>/_edge/tenant_info` (pinning `https://<site>`, sending
        no `Authorization` header). On any network failure, non-2xx status, or
        missing `cloudId`, throw `JiraError("cloud-id")`, so settings asks for
        a pasted ID.
    *   `me()`: `GET /rest/api/3/myself` (returns `{ accountId, displayName, timeZone }`).
        Used by Test connection and to check a pasted cloud ID.
    *   `fields()`: `GET /rest/api/3/field`, the Jira fields of the site as
        `{ id, name }`. Settings resolves a typed field name or ID against it. A
        reply that is no array is `invalid-reply`.
    *   `search(jql, fields)`: async iterator over **GET**
        `/rest/api/3/search/jql` with query parameters `jql`, one comma-joined
        `fields` parameter, `maxResults` and `nextPageToken` (omitted on the
        first page; paging stops when `!data.nextPageToken || data.isLast`).
        POST is unusable from a Thymer origin (403 XSRF for browser UAs, see
        the 2026-12-15 amendment); pages cap at 100 issues, so request 100.
    *   `search` options: `opts.max` limits how many issues get their full
        comment list. `opts.known(issue)` returns a list that the caller already
        holds, so no request goes out.
    *   Transport adapted from `../thymer-todo/src/vikunja.js:393-471`: one
        request at a time, `MIN_GAP_MS = 100`, `TIMEOUT_MS = 15_000`
        (an `AbortController` timer that is cleared when the request ends),
        `redirect: "error"`, gateway origin pinned to
        `https://api.atlassian.com`, `RETRY_AFTER_CAP_MS = 600_000`. HTTP `429`
        throws `JiraError("rate")` with `retryAfterMs` immediately so
        `refresh.js` applies the shared cooldown; `5xx` and network errors get
        one retry with jitter up to 2 s, except a `5xx` that sends `Retry-After`; `TimeoutError`/`AbortError` maps to
        `JiraError("network")`. A final `429` or `5xx` sets `pace.until` to
        `now + cooldownMs(e)` (`cooldownMs` and `COOLDOWN_FLOOR_MS` live here);
        until then every gateway request on the shared pace for the same site
        and token (`pace.untilFor`) throws `rate` without fetching; another
        site or token is not held (g6f). The cancel signal is checked at dispatch, after the
        pacing wait, and again when the reply arrives: a late reply becomes
        `cancelled`. plugin.js builds the signal from `identityChanged`, so a
        new site or cloud ID cancels too. A configuration save cancels a round
        as well, but no Paste and no Embed, because only a round writes result
        regions.
        Paste rechecks it before its write. The write branches are removed.
        A request in flight is aborted once the signal turns true (checked every
        250 ms), so the shared queue does not wait out the timeout (g6f). Error
        messages name the request path without its query or cloud ID, and carry
        Jira's reason from `message`, `errorMessages` or `errors` (lqh).
    *   `JiraError.kind` is one of `auth`, `forbidden`, `missing`,
        `bad-request`, `rate`, `server`, `network`, `invalid-reply`, `cloud-id`, `cancelled`.
        Every message passes through pure `redact(text, token)` from
        `issue.js` (no `localStorage` import, keeping `jira.js` Node-testable).

#### 11. `src/issue.js` (Create)

*   **Type / Scope**: pure rules. No SDK, no fetch, no clock.
*   **Proposed Changes**:
    *   `keysOf(segment, site)`: returns `Array<{ key, start, end }>` for all
        keys in a `text` segment
        (`/(?<![\p{Ll}\p{Lu}0-9_-])([A-Z][A-Z0-9_]+-\d+)(?![\p{Ll}\p{Lu}0-9_-])/gu`), or `[{ key, start: 0, end: 0 }]`
        for a `link` or `linkobj` URL `https://<site>/browse/<KEY>` (allowing
        optional `?query` or `#fragment`; skipped when `site` is empty).
    *   `normalizeSite(site)`: strips scheme, path, and trailing `/` to a bare
        hostname.
    *   `render(template, issue)`: the token table above. Paths: `%issuetype%`
        (`fields.issuetype?.name`), `%assignee%` (`fields.assignee?.displayName`),
        `%priority%` (`fields.priority?.name`), `%reporter%`
        (`fields.reporter?.displayName`), `%resolution%`
        (`fields.resolution?.name`), `%fixversion%` (joins
        `fixVersions[].name` with `", "`), `%statuscategory%`
        (`fields.status?.statusCategory?.name`).
    *   `unknownTokens(template)`: returns unknown `%...%` tokens for settings
        validation.
    *   `levelFields(fields, level)`, `DEFAULT_FIELDS`, `LEVELS`, `QUERY_LEVELS`,
        `resolveLevel(target, config)` and `highestLevel(levels)` hold the rules
        of "Levels".
    *   `fieldsFor(level, template, fields?)`: the Jira field list. It holds
        the field IDs of `levelFields`, the fields that the template tokens
        need, and `updated`. `%key%` is explicitly excluded (Jira always
        returns `issue.key`). Only known tokens map, and unknown `%...%` tokens
        are ignored: `%fixversion%` → `fixVersions`, `%statuscategory%` →
        `status`, others lowercase token name.
    *   `fieldText(value)` and `fieldsMd(list, issue)`: the escaped text of the `fields`
        part, one `Name: value` line for each field that has no place of its own. An
        object shows its displayName, name, value or key (a parent), a cascading
        select shows its value and child as `HW > Disk`, an attachment shows its
        filename, and an issue link shows its type side and the key, for example `blocks ABC-2`.
        The counters show their value: votes (`0`), watchCount (`3`), a progress as its percent
        (`50%`) or else its total, a time tracking as its parts that exist (`2h spent, 3h left,
        5h estimated`), and a worklog as its total.
    *   `owned(level, issue, list?)`: the summary, the full
        hash (32-bit FNV-1a as 8-char lowercase hex over the UTF-8 bytes of
        recursively key-sorted JSON) and the stamp of "Ticket store". The
        hashed value holds the summary, the `[id, name, text]` of each other
        field, and the raw description and comments when the list holds them.
        Missing strings hash as `""`, and `null` and `[]` stay in raw ADF and
        `comments`. `readStamp(text)` is the one reader of the stamp.
        `stale(row, level, fields?)` is the one stale rule.
    *   `plan(issues, rows, level, fields?)`: `rows` are
        `{ key, hash, parts?, level?, setId? }`. It returns one entry per issue
        with `action` and `redo`. The `action` is `create`, `update` or `skip`.
        A row is skipped only when its hash is equal and it is not stale. `redo`
        names the body parts to rewrite: a part that the level holds with
        another stored hash or none, or that left the level: the part is emptied.
    *   `toMarkdown(adf, tables = true)`: returns `""` for null/invalid ADF; implements the
        node table of "Rich text" (skipping Markdown escaping for `code` marks
        and `codeBlock`s; wrapping inline `code` in `` `` `...` `` `` when text
        contains `` ` ``; one style per run of neighbouring text: `code`, else
        `link`, else `strong`, else `em`, no strike; list indent of the marker's width;
        `date` as UTC `YYYY-MM-DD`;
        cards as `[url](url)`; `mediaSingle` once), with the 10,000-char cap
        including closing code fence and suffix.
    *   `formatComments(comments, timeZone = "UTC", total = 0)`: takes `comments` array
        (`fields.comment?.comments`), newest first, each
        `### <author> — <YYYY-MM-DD HH:mm>` (null author → `"Unknown"`) from
        `comment.created` formatted in `timeZone`, `"No comments."` when empty,
        capped at 10,000 chars for the note (stops converting older comments once
        the 10,000-char budget is reached, and truncates a single comment if
        needed so header + body + `… [truncated, see Jira]` stays within
        10,000 chars; wraps `Intl.DateTimeFormat` in `try/catch`, falling back
        to `"UTC"`). `/search/jql` returns at most 20 comments per issue, so the
        client fetches the newest 100 when `total` is larger, and the note ends
        with the count of comments it does not show.
    *   `formatJqlTime(epochMs, timeZone)`: formats `"YYYY-MM-DD HH:mm"` in
        `timeZone` via `Intl.DateTimeFormat.formatToParts` with `hourCycle: "h23"`
        (wrapping `Intl.DateTimeFormat` in `try/catch`, falling back to `"UTC"`).
    *   `withUpdatedFilter(jql, since)`: returns `jql` unchanged when `since` is
        `null`; otherwise splits off any trailing case-insensitive
        `ORDER BY ...` clause outside quoted strings, omits `(<filter>) AND `
        when `<filter>` is empty/whitespace, otherwise wraps
        `(<filter>) AND updated >= "<since>"` and re-appends `ORDER BY ...`.
    *   `linkTitle(issue, template)`: `render` with line breaks replaced by
        spaces.
    *   `redact(text, token)`: pure token redaction helper.
    *   `linkify(segments, site, template, issues)`: the paste conversion. A
        resolved `link` segment becomes one `linkobj`. A resolved span of a
        `text` segment splits into `[prefix, linkobj, suffix]`.
    *   `resultSegments({ title, url })`: the one `linkobj` segment of a result
        line. `browseUrl(site, key)`: `https://<site>/browse/<KEY>`.

#### 12. `src/store.js` (Create)

*   **Type / Scope**: the only module for collections, records and lines; `plugin.js` keeps UI,
    events and its own plugin configuration.
*   **Proposed Changes**:
    *   `openStore(data, events, deps?)` takes `deps` of `getSite`, `onError` and
        `sleep`. It finds or creates the hidden collection "Jira data" (`custom`
        marker `jira_data`). It finds the hidden collection "Jira tickets"
        (marker `jira_tickets`), which the first upsert makes. Concurrent
        creation resolves by the lowest GUID
        (`../thymer-todo/src/thymer.js:127-146`). One scan marks every
        collection with a marker, winner or loser, as plugin data. Its events
        are ignored and its records are never user lines, also for a collection
        that another device makes later (kvl7.20). "Jira data" holds the records
        "state" and "links" (lowest-GUID tie-breaker).
    *   `state`: every value is line meta (`setMetaProperty`) on the one reserved
        state line: `jira.round`, `jira.wm.<id>`, `jira.fp.<id>`,
        `jira.behind.<id>` and `jira.reconciled`. The API has `getRound()` and
        `setRound(ms)`, `getWatermark(id)` and
        `setWatermark(id, wm, fp, behind)` (one write for the three),
        `getReconciled()` and
        `setReconciled(ms)`. Every read is live.
    *   `lines`: the link index and the line operations. The index rules are in
        "Links".
        *   Index: `index()` lists live entries and leaves detached ones out.
            `add(line, key, title, level?)` writes an entry. `pins()` and
            `namedKeys()` read it. `settled()` is false while it rebuilds.
        *   Reads and writes: `eligibleForPaste(line)`, `readSegments(line)`,
            `replaceSegments(line, segments, expected)`, `write(line, text)` and
            `insertAfter(line, segments)`. `replaceSegments` refuses when the
            line no longer equals `expected`. `write` is the writer of the line
            commands, and it refuses an ineligible line.
        *   `rewrite(line, key, oldTitle, newTitle)` follows the table
            `rewriteAction`: `written`, `skipped`, `detached`, `deferred` or
            `indexed`. `recentlyEdited(line)` is true if a local
            `lineitem.updated` fired for that line in the last 1.5 s.
        *   `isOwnWrite`, `isSelfWrite` and `isHidden(collectionGuid)` serve the
            event handlers.
    *   `tickets`: `rows()` (the stored `{ key, hash, parts, level, setId }` of the
        current site), `upsert(issue, owned, rendered)`, `guidOf(key)`
        and `trashOrphans(opts)`. The rules are in "Ticket store" and "Orphan
        pass".
        *   Property provisioning matches fields by `id`, then by `label`, and
            throws on an incompatible type. `conf.views` stays untouched. The
            collection handle is refreshed after a save (`thymer.js:143`).
        *   `upsert` creates the record when needed and sets the title, `Jira id`
            and `Key`. It writes each body part for which `rendered` has
            Markdown, and `Jira hash` last.
        *   The map from Jira ID to record is built from `getAllRecords()`. It
            stays current through `record.created`, `record.updated` (a trashed
            record leaves it and an untrash puts it back), `record.moved` and
            `'reload'`. When a trash leaves no record under an ID, the next call
            rebuilds the map once, so a surviving duplicate takes over (l70f).
            A `getAllRecords()` call made after a trash event no longer lists
            the record, on this client or another (probe rows kvl7.23 and
            kvl7.31). A scan that was in flight when the event came can still
            list it, so the store keeps a set of trashed GUIDs and never maps
            them (`src/store.js:197`).
    *   `results`: `gone(note)` is true for a missing or trashed note and reads
        no line; `read(note)` returns `keys` (result lines and tables) and `lines`
        (result lines alone); `write(note, entries)` and `writeTable(note,
        keys, signature, md)`. The rules are in "Result notes" and "Result tables". `embeds`: `ok()` and `ensure(line, record | null, note?, held?, region?)`.
        The rules are in "Embeds".
    *   `off()` removes every listener that `openStore` registered.

#### 13. `src/refresh.js` (Create)

*   **Type / Scope**: one refresh run.
*   **Proposed Changes**:
    *   `blockedBy({ now, round, running, authHalt, hasToken, siteMismatch, localCooldownUntil })`
        returns the first closed gate, or `null` when a round may start. A
        manual refresh reports it. `closedGate` checks the subset that Paste shares: a token, no site
        mismatch, no auth halt and `now >= (localCooldownUntil ?? 0)`.
    *   `refresh({ jira, store, config, session, now, reconcile })` returns
        `{ fetched, written, halted?, errors? }` and runs the steps of "Refresh
        cycle". `written` counts ticket upserts, result-line writes and link
        rewrites. It reads and updates `session.issueCache`, `session.lastIssue`,
        `session.timeZone` and `session.localCooldownUntil`.
    *   `upsertKeys(round, keys, level)` is the fetch-and-upsert of step 5.
        `upsertNow(deps, keys, level)` runs it without the round lock: it neither
        reads nor writes `jira.round`, so the Embed command stops no round of
        another device.
    *   `pasteFailureAction`, `coolDown` and `cacheIssue` hold the rules of
        paste failures, cooldowns and the session cache, so tests can pin them.
    *   In-memory cache: `session.issueCache` (`Map` of key to the last fetched
        issue), a FIFO of at most 500 entries (thymer-jira-u2y), cleared on a
        template change or a site, token or cloud ID change (thymer-jira-xis). A
        retried round reuses its completed comment lists; the paste handler
        does not read it (thymer-jira-83r).

#### 14. `src/device.js` (Create, adapted)

*   **Type / Scope**: per-device secrets.
*   **Proposed Changes**: adapted from `../thymer-todo/src/device.js` (without
    `./engine.js`). Key `davdittrich.jira.auth` holds `{ site, token, cloudId }`.
    Exports `readAuth`, `writeAuth`, `clearAuth` and `replaceAuth(expected, next)`:
    a compare-and-set that writes (or clears on `null`) only while the stored
    auth equals `expected`. Test connection, Save and the Save restore use it,
    so a Clear token during their await wins. A cloud ID a round stored meanwhile
    beside an `expected` without one is not a change (yz8). `identityChanged(stored, site, token,
    cloudId?)` is the one identity rule: `sessionAuth`, Paste and the plugin's
    cancel signal read it. `sessionAuth(session, auth?)` is how plugin.js and
    Paste read the auth for a call or a gate; on a change it resets the session.

#### 15. `src/settings.js` (Create, adapted)

*   **Type / Scope**: settings panel (draws only).
*   **Proposed Changes**: `openSettings(owner, panel, session)` from
    `../thymer-todo/src/settings.js`. Fields: the site, the token (empty means
    unchanged), the cloud ID (shown and editable), the template with a live
    preview against `session.lastIssue` (before a sync: the sample `SAMPLE_ISSUE`
    as `Example: DEMO-123 ...`), the default level, the fields of each
    level and the queries.
    *   Fields per level: one input per level, with comma-separated entries that
        list only what the level adds. Save resolves a changed input once
        through `jira.fields()`: an ID first, then a name among the stored fields
        (own level, then the others), then a name that ignores case. So a doubled
        name keeps the ID it was saved with. An unknown `customfield_<digits>`
        stays with a warning. Any other unknown
        entry refuses the save and nothing is written. A field whose name holds
        a comma shows as its id.
    *   Queries: JQL, level (with `default`), the note shown by name and the form
        shown read only. "Use the open note" takes the note that was open before
        the panel. A query can be added or removed.
    *   Keyboard and screen reader: each query row is a group named `Query N`.
        "Use the open note" changes its row without a redraw and says in the
        status line "The query will use the note NAME. Select Save to finish."
        (or "The query will use the open note. Select Save to finish." for a
        note without a name). The line keeps the status icon as it was. After Remove the
        focus goes to the next row's Remove, or to Add query; after Clear token
        it goes to the token field. A running Test connection or Save is
        `aria-disabled`, so it keeps the focus. The styles fix no theme colour.
    *   Site: Test connection and Save read the field through one helper. A
        value that gives no host name with a dot says "The site is not a host
        name. Enter it like example.atlassian.net." and writes nothing.
    *   A failed cloud ID lookup names `https://SITE/_edge/tenant_info`, where
        the user copies `cloudId` from. A passed test while the saved site
        (read live) is another one adds "Links will open https://SITE. Select
        Save to finish." A Save that leaves no cloud ID stored still saves and
        warns "No cloud ID is stored, so tickets may not sync: select Test
        connection." A Save after which the token is gone (a Clear token
        during the save) says "Saved. The token was cleared on this device;
        enter a new one and select Test connection." with no cloud ID warning;
        other warnings are added behind "Warning:".
    *   Save refuses a query with no JQL or no note, and two queries on one note.
        The panel draws the stored configuration, read live, and remembers its
        site, template, level and fields, again after each Save of its own.
        When they differ from the stored ones right before the auth write, Save
        writes nothing and says "The settings were changed in another panel or
        on another device. Reopen Settings, then make your change again."
        It keeps a query that a line command stored while the panel was open,
        unless the panel removed it. A row that the user did not edit takes the
        query that is stored now, and an edited row wins. The stored queries are
        read after the field lookup, with no wait before the save. A successful
        save makes the saved queries the panel's new baseline and shows them,
        and keeps a change made while it ran. Save writes
        the auth first and restores it
        when the configuration save fails or is refused. A Clear token or a
        newer token during the field lookup wins: Save says "The stored token
        changed during the save; nothing was saved." and saves no configuration.
    *   Buttons: Test connection (`me()`), Clear token and Save. Test connection
        and Save persist the resolved `cloudId` to `davdittrich.jira.auth`.
        `sessionAuth` resets the session after a change of site, token or cloud
        ID. A passed Test connection also clears `session.authHalt`. A trust
        note says that other plugins can read the token.

#### 16. `plugin.js` (Create)

*   **Type / Scope**: plugin entry and wiring.
*   **Proposed Changes**:
    *   `onLoad`: read the configuration through `readConfig` (see File 8) and
        the auth. Set `session = { issueCache, notFound, lastIssue, timeZone,
        authHalt, localCooldownUntil, running }`. When the stored token belongs
        to another site than the configuration (`siteMismatch`), clear the stale
        `cloudId` through `writeAuth` and show a site-mismatch status message.
        Then add the status bar item, the settings panel type, the event
        handlers and the commands. Open the store with
        `openStore(this.data, this.events, { getSite, onError })`, one open at a
        time. When it is open, the page check runs.
    *   Commands, each with the label prefix "Jira: ": Refresh now and Settings.
        Add a query… opens settings. Peek ticket and Embed ticket… act on the
        open note. Clear token clears the token. The rules are in "Commands".
    *   Line commands: `createLineCommands` (from the package) gets the
        workspace guid, the store's line writer `lines.write` and its
        hidden-collection rule `lines.isHidden`, and registers `!jira`,
        `!jira-jql` and `!jira-table`. A name that another plugin holds shows one status line.
        Unload runs each cleanup in its own `try`, so `off()` always runs and
        removes the entries.
    *   Paste: a local `lineitem.created`, or a `lineitem.updated` that carries
        segments, arms one 1.5 s timer per line. A line of a hidden collection
        arms none, and neither does an own write (`lines.isOwnWrite` on a created
        event, `lines.isSelfWrite` on an updated one). `runPaste` then follows "Paste". Its gates are `closedGate`,
        its eligibility check is `store.lines.eligibleForPaste`, and it leaves a
        line that `claimsLine` names.
    *   Page check: `panel.navigated` and `panel.focused` call `checkPage`. The
        active record counts as Jira data when the link index lists it or when
        it is the note of a query. Then `blockedBy` decides. `refresh` runs with
        `reconcile` true when `jira.reconciled` is 24 hours old or older.
    *   Settings save: a configuration equal to the stored one is not saved and
        reloads no device. Else `saveSettings` first clears the result region of every
        query that the save drops, replaces or moves to another note. Then it
        saves `site`, `template`, `level`, `targets` and `fields` into the
        configuration. Only one save runs at a time. A second one is refused
        with a message, and a refused line command gets its text back. A queue
        would run after the reload, in an instance that Thymer has unloaded. A
        line command and the settings panel start from the stored
        configuration (`liveConf`), read through a fresh plugin handle, because
        an instance keeps the configuration of its load.
    *   Status bar: idle with the time of the last refresh, or the message of the
        last error kind formatted by `describe(err)`, with the action that
        fixes it. A round with several errors shows the last one that is no
        notice about a cap, else the last one, and counts the others.
        `setStatus` is the one writer of the item. The text shows in
        full for 8 seconds, then the label shrinks to nothing and the icon
        stays, so the item takes little room. The caller names a tone. With
        `ok` the icon is the ticket, with `problem` (the default) a warning
        triangle, until the next call; each also sets the tooltip to the full
        text. With `keep` (a usage hint, a progress cue) only the label
        changes: icon and tooltip stay as they were.

#### 17. `dist/plugin.js` (Create, generated)

*   **Type / Scope**: committed bundle, as in the siblings.
*   **Proposed Changes**: written by `npm run build`. `npm run check` fails if
    it is stale.

#### 18. `test/issue.test.js` (Create)

*   **Type / Scope**: unit tests, `node --test`.
*   **Proposed Changes**:
    *   `keysOf`: multiple keys in one `text` segment, key at the start and end
        of the line, hyphenated identifiers (`CVE-2024-12345`, `PROJ-123-branch`)
        ignored, URL with `?query`/`#fragment`, URL of another site (ignored),
        empty `site` (ignored), lower case (ignored), a `linkobj` returns
        `[{ key, start: 0, end: 0 }]`.
    *   `normalizeSite`: strips scheme, path, trailing `/`.
    *   `render` / `unknownTokens`: every token, `%fixversion%` multi-value,
        `%statuscategory%`, an empty field, an unknown token.
    *   `fieldsFor`: each level, and a template that needs extra fields.
    *   `levelFields`, `highestLevel`, `resolveLevel`, `fieldText`, `fieldsMd` and
        `resultSegments`: one test each. A higher level holds every lower level.
    *   `owned`, `plan`, `readStamp` and `stale`: create, update and skip on an
        equal hash. The hash is pinned per level. Part hashes and the stamp read
        back through `readStamp`. A row of an old format is stale, and a higher
        stored level is not. A changed field list changes the setId and the hash.
    *   `toMarkdown` / `formatComments` / `formatJqlTime` / `withUpdatedFilter`:
        one test per node-table row, `code`/`codeBlock` unescaped, an unknown
        node, the 10k cap including suffix and closing fence, escaping, P0.7
        fixtures, comment formatting with null author, `hourCycle: "h23"`
        midnight formatting, `ORDER BY` preservation, empty/`ORDER BY`-only and
        quoted `"order by"` JQL.

#### 19. `test/jira.test.js` (Create)

*   **Type / Scope**: client tests with a stubbed `fetch` and a fake clock.
*   **Proposed Changes**: replies 200, 400, 401, 403, 404, 429 throwing
    `JiraError("rate")` immediately with `retryAfterMs`, 5xx then 200, a network
    `TypeError`, a body that is not JSON, a redirect, a reply from another
    origin, two pages with `nextPageToken`, a cloud ID lookup that fails (no
    `Authorization` header, non-2xx, missing `cloudId`), `site` normalization.
    Runs in Node with no `localStorage` and asserts no error message contains
    the token.
    It also covers `fields()`, which lists the fields of the site and refuses a
    reply that is no array. `search` completes no comments past `opts.max`, and
    `opts.known` returns a held comment list at no cost.

#### 20. `test/refresh.test.js` (Create)

*   **Type / Scope**: refresh tests with a fake `jira` and a fake `store`.
*   **Proposed Changes**:
    *   `blockedBy` names the closed gate that blocks a round. The gates are
        no token, a site mismatch, a cooldown, an auth halt, less than 10
        minutes since the last round and another round running. `closedGate`
        checks the shared subset that Paste uses.
    *   Watermarks:
        *   the first round queries from the epoch and stores no watermark when 0
            issues return;
        *   a changed JQL, level, note, template or site resets the affected
            watermark;
        *   a query level of "default" resolves to the config level read at the
            start of the round;
        *   a watermark never moves backwards and stays below a ticket whose
            write failed;
        *   500 issues in one overlap window keep the watermark and warn to
            narrow the JQL;
        *   a query over 500 issues converges in ordered batches.
    *   Result regions:
        *   a round writes tickets and one region per query and nothing else;
        *   the note holds the keys in query order, and a key that left the query
            loses its line;
        *   a truncated membership deletes no line and says so;
        *   a gone note is reported and the round goes on;
        *   a key with no ticket record is fetched by key before its line is
            written;
        *   the round passes the record GUID of each ticket to the region write.
    *   Result tables: the columns and the row order; a ticket without a column
        field is fetched once; a ticket Jira did not return leaves the table; an
        unchanged table asks only the membership; 200 tickets give 199 rows and a
        message, and every key stays protected from the orphan pass.
    *   Levels:
        *   a key that a minimal and a complete query name is upserted once, at
            complete;
        *   a failed higher-level membership never lowers a stored stamp;
        *   a key pinned complete and named only by a minimal query is upserted at
            complete, and a second round writes nothing;
        *   a key pinned complete with no stored row and link lines that are all
            marked not found makes no by-key request in an hourly round
            (kvl7.28);
        *   a stale row (no level, a lower level or a changed field list) is
            fetched again without the `updated` filter.
    *   Cost: when nothing changed, a round makes one membership search
        (key and `updated`) and one batch search per query, one search per link chunk and no write. A
        chunk holds no key that the membership shows as unchanged. An
        unchanged ticket causes no write. Link keys go in chunks of 500.
    *   Links: a ticket that a query already fetched is not asked again. A
        ticket that only a link names goes in the link chunk. A changed link is
        rewritten once, and a link the user edited is detached. A `400` chunk
        bisects, and a bare-key `400` leaf marks the entry as not found. A moved
        ticket updates the link under its old key. A deferred rewrite holds the
        links watermark back.
    *   Failures:
        *   `401` restores the previous `jira.round` and halts;
        *   `network` and `invalid-reply` restore it and set a 60 s local
            cooldown;
        *   `rate` and `server` write a shared cooldown of at least 60 s that
            honours `Retry-After`;
        *   a `400`, `403` or `404` for one query is isolated;
        *   a cancel stops the round before the next write;
        *   a store that refuses every write stops after three tries;
        *   a round whose lock another device took writes nothing more.
    *   Daily pass: the first run sets the baseline `jira.reconciled`. The daily
        pass rechecks marked links and runs the orphan pass once, with the
        region keys, the upserts of that run and the cap. A manual refresh, an
        hourly one and the baseline run start no orphan pass. A failed region
        write, a failed membership, an unreadable ticket store or a lost lock
        each stop it.
    *   `upsertKeys` and `upsertNow`: chunking, the shared upsert helper, no
        write of the shared round, and the auth failure that halts.

#### 21. `test/fakes.js` and `test/fixtures/*.json` (Create)

*   **Type / Scope**: test doubles and recorded replies.
*   **Proposed Changes**: an in-memory `store` with the same interface as
    `store.js`, and a `jira` fake that replays fixtures. The fixtures are the
    P0.7 recordings with names, emails and account IDs replaced by
    placeholders before commit.

#### 22. `scripts/live-gate.mjs` (Create)

*   **Type / Scope**: release gate, run by hand.
*   **Proposed Changes**: reads `JIRA_SITE` and a token (`ATLASSIAN_TOKEN`, else `JIRA_TOKEN`) from the
    environment or `.env` and never prints them. It runs `me()` and one two-page search
    through `src/jira.js` and prints pass or fail per step. It sends reads
    only.

#### 23. `README.md` (Create)

*   **Type / Scope**: user documentation.
*   **Proposed Changes**: `README.md` covers
    *   what the plugin does: links, queries on a note and line commands;
    *   how to install it from a URL, get a token and set up each device;
    *   the cloud ID fallback and the trust boundary;
    *   the undocumented gateway route and what happens if Atlassian closes it;
    *   the off switches (Clear token, remove a query);
    *   what was tested on which client.

#### 24. `LICENSE`, `.gitignore` (Create, copied)

*   **Type / Scope**: repository files.
*   **Proposed Changes**: MIT licence as in the siblings. `.gitignore` from
    `../thymer-languagetool/.gitignore`, which also keeps root review reports
    (`/*.md` except `README.md`) out of the repository.

#### 25. `docs/designs/jira.md` (Existing)

*   **Type / Scope**: this design document.
*   **Proposed Changes**: kept in `docs/designs/jira.md`.

#### 26. `thymer-line-commands` (Package)

*   **Type / Scope**: the shared `!name args` line-command protocol, a Git
    dependency pinned at `v1.0.1`. A committed `.npmrc` holds `allow-git=root`.
*   **Proposed Changes**: `createLineCommands({ events, ui, data, plugin, workspace, write, isHidden? })`
    returns `{ register, claimsLine, off }`. The rules are in "Commands". The
    package has no runtime dependency, so a copy in another plugin stays
    interchangeable.

#### 27. Tests of the hidden ticket store (Create)

*   **Type / Scope**: `test/store.test.js`, `test/plugin.test.js`,
    `test/settings.test.js`, `test/paste.test.js`.
    Unit tests, `node --test`, over the fakes of `test/fakes.js`. Only the live
    gate needs Thymer.
*   **Proposed Changes**:
    *   `store.test.js` covers six groups:
        *   Ticket records. An upsert writes the `Jira id`, `Key`, title and
            stamp and nothing else. The Jira ID alone is the identity. The
            lowest GUID wins a duplicate. A site switch makes a fresh record. A
            renamed property keeps working. A load finds the collection and the
            first upsert makes it. One key from two notes gives one record.
        *   Body parts. A part is rewritten alone when its hash moved. The part
            writer deletes only the lines of its own part. It never deletes a
            line the user moved. A failed write or delete keeps the old stamp.
        *   Result notes: the lines above the marker stay byte-equal. Keys land
            in query order. A key that left loses its line and its child. A
            refused delete throws. A write reports its changes. A gone note
            answers `{ gone: true }`.
        *   Result tables: one table of the plugin under the first marker, no SDK write for an
            identical signature, a failed or stopped write is repaired, one form
            at a time, and no user table is deleted. The cell links enter no
            index, and the created events are known for five seconds.
        *   Embeds: the self-check passes, fails and removes only its own line.
            A result line gains one embed as first child, also when the line is
            not readable by GUID yet. A duplicate embed goes, and so does an
            embed of another ticket. Other children stay. Embedded lines are
            foreign to the plugin region.
        *   Orphan pass: a record goes on the second consecutive pass. The cap,
            the round lock, the settled index and the back-reference veto each
            stop a trash. An untrash puts the ID back.
        *   Link index: the five outcomes of `rewriteAction`, off entries, pins
            with their site stamps, and moved or trashed pages. A refused index
            write is retried. A collection with a marker is plugin data, a late
            or losing one too.
    *   `plugin.test.js` covers the gates, the cooldowns and the auth halt. It
        covers `readConfig`: a query has a note and a form, a stored collection
        is dropped, a missing ID stays stable, and the field sets validate. It
        covers `checkPage` (a round only for a query's note), Peek, Embed ticket,
        `!jira`, `!jira-jql` and `!jira-table` with their argument parser. A removed, replaced or
        re-noted query clears its old region once, before the save. A save stops
        the running round.
    *   `settings.test.js` covers the identity and cloud ID rules and the Save
        and Test connection races. It covers queries: a note and a JQL are
        required, one query per note, "Use the open note", and a query that a
        line command stored while the panel was open. It covers the field inputs
        through `resolveFieldEntries` and `fields()`.
    *   The package's own tests cover the parser, one run per Enter, a registry
        that two plugins share and a name another plugin holds. They cover
        `claimsLine` and the lone `!` list. A bundle test in this repository
        counts one copy of the registry key in `dist/plugin.js`.
    *   `paste.test.js` covers the paste journey, and that a line a line command
        claims is never converted. A command that registers during the fetch
        keeps its line.

### Verification Plan

*   **Stage 0**: `docs/probe-results.md` shows pass for P0.1-P0.9 on web and
    desktop, with dates. Mobile has a manual row. P0.1 may fail if the pasted
    cloud ID works (G7). Any other failure stops the build.
*   **Compilation/Build**: `npm run build`; `npm run check` (tsc strict plus a
    stale-bundle check).
*   **Unit Tests**: `npm test` (`node --test` over `test/*.test.js`). Each test
    in files 18-20 is written first and seen failing (red-first).
*   **Static Analysis & Linting**: `npm run check`.
*   **Test Coverage Requirement**: no percentage target. Every row of the
    node table, every error kind, and every refresh rule in file 20 has a
    test.
*   **Efficiency checks** (G5), measured in `refresh.test.js` with a counting
    fake:
    *   nothing changed: one membership search (key and `updated`) and one
        batch search per query, one search per link chunk, and 0 writes;
    *   a page without Jira data: 0 requests;
    *   a second page or a second device within 10 minutes of a round: 0
        requests;
    *   unchanged ticket: 0 writes.
*   **E2E/Integration**: `node scripts/live-gate.mjs` against the real site
    before each release. Then a manual run in Thymer web and desktop of the
    seven CUJs, recorded in `docs/probe-results.md`. Mobile: CUJ 1-3 by hand.
*   **Live evidence**: the rows that start with "kvl7" in
    `docs/probe-results.md` record the Thymer facts this design relies on. These
    are the embed through `props.itemref`, opening and peeking a hidden record,
    back references, the trigger characters, the slash menu and the table
    write. Only a live run on the current revision may add or change a pass
    row. `scripts/check-complete.sh` checks the Stage 0 and CUJ rows against the
    current code.

*Drafted with EGM*
