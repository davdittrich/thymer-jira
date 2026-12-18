# Jira for Thymer

Read-only Jira Cloud in Thymer: paste an issue key or URL and it becomes a live
link with the ticket's data in your own format. Put a JQL query on a note and
the note lists its tickets, each with the record of the ticket embedded below
it. When you open or focus a Jira page, or run **Jira: Refresh now**, changed
tickets update (at most one automatic round every ten minutes). Nothing is ever
written back to Jira — the plugin only reads.

## Install

A plugin runs with your access to the workspace, so read the code before you
install it. The easiest route is the GitHub address; Thymer reads the manifest
[`thymer-plugin.json`](thymer-plugin.json) and fetches the built files from this
repository.

1. Open the Command Palette in Thymer and run **Plugins**.
2. Select **Install plugin** → **Install from URL**.
3. Paste `https://github.com/davdittrich/thymer-jira`.
4. Select **Load Plugin**, review the details, then select **Install**.

To update, select **Check for updates** in the same panel. Your token lives in
`localStorage`, outside the plugin files, so an update never touches it.

## First setup (per device)

1. Open **Jira: Settings** from the Command Palette (or click the ticket icon
   in the status bar).
2. Enter your site (`<site>.atlassian.net`) and a personal API token, then
   select **Test connection**.
3. Paste the cloud ID. Thymer tries to look it up, but the browser blocked that
   lookup (CORS) on both probed clients. **Test connection** verifies the pasted
   value with `GET /myself`.
4. Select **Save**. Until you do, the keys you pasted do not convert and
   nothing syncs.

The token and cloud ID stay in this device's `localStorage` under
`davdittrich.jira.auth`; they are never part of the shared plugin configuration.
A second device without a token shows "needs token" and sends no requests
until you enter one there — it still sees every link and record the first
device synced, because Thymer carries those.

### Getting a token

Create one at `id.atlassian.com` → Security → **API tokens** (Atlassian's
personal API token, not OAuth). It reads issues through the Jira Cloud
gateway; give it nothing more than read access to the projects you sync.

## Link format: the template

Link text follows your template of `%token%` placeholders, with a live preview
in the settings panel:

| Token | Renders as |
| --- | --- |
| `%key%` | the issue key, `PROJ-123` |
| `%summary%` | the issue title |
| `%status%`, `%statuscategory%` | the status and its category |
| `%issuetype%`, `%priority%`, `%resolution%` | type, priority, resolution names |
| `%assignee%`, `%reporter%` | display names |
| `%fixversion%` | fix versions, comma-joined |

Unknown `%...%` tokens render as themselves and the settings warn about them
on save. The default is `%key% %summary% (%status%)`.

## Queries on a note

Type `!jira-jql project = DEMOPL AND sprint in openSprints()` on a line of a
note and press Enter. The line turns into a code line. The note then gets a list
at its end: one link line for each ticket, in query order, with the record of the
ticket embedded below each link. Put a level before the JQL to choose one, for
example `!jira-jql complete project = DEMOPL`. A note holds one query, and a
second `!jira-jql` replaces it. Settings holds the same queries. Its **Use the
open note** button points a query at the note you have open.

The list sits below a marker line. Your own lines above the marker stay yours,
and the plugin changes nothing above it. When the last round is ten minutes old
or more, a round fills the note after you save the query. Otherwise run
**Jira: Refresh now**.

## Commands

| Command | What it does |
| --- | --- |
| **Jira: Refresh now** | Runs a round at once. |
| **Jira: Settings** | Opens the settings panel. |
| **Jira: Import JQL…** | Opens the settings panel, where you add queries. |
| **Jira: Embed ticket…** | Lists the known tickets, then writes the link and the embed at the line you edited last. |
| **Jira: Peek ticket** | Opens the record of the ticket on the open note in a split panel. |
| **Jira: Clear token** | Deletes the token of this device. |
| `!jira KEY [level]` | Type it on a line and press Enter. It writes the link and the embed of one ticket. With a level, the ticket keeps that level while the line exists. |
| `!jira-jql [level] JQL` | Type it on a line and press Enter. It sets up the query of the note. |
| `!` | Type it alone and press Enter. It lists every line command of every plugin. |

`!jira-table` is not available. Thymer lets a plugin write no native table (see
[docs/probe-results.md](docs/probe-results.md)). The command waits for support in
the plugin API.

## Detail levels

Each query picks a detail level. It decides which Jira fields the plugin
requests, so a lower one costs less data. The choice `default` takes the setting
in Settings. Settings also lets you edit the fields of each level, under
**Fields per level**. These are the defaults:

- **minimal** — key, title and status.
- **extended** — plus priority, assignee and the description.
- **complete** — plus the comments of the ticket.

The plugin keeps each ticket once, in a hidden "Jira tickets" collection that the
sidebar does not show. The record holds the fields, the description and the
comments in marked parts. The plugin rewrites a part when it changes. A note
shows the record through the embed below each result line. A ticket that several
queries name takes the highest of their levels. `!jira KEY complete` pins that
level while its line exists.

A ticket that leaves a query loses its line in that note in the next round. Its
record stays until the daily cleanup. The cleanup trashes a record that no link,
result line or embed names. A query that matches more than 500 tickets lists the
first 500, keeps the lines that the note already has, and says so on the status
bar.

The comments part holds the newest comments that fit and says how many older
ones it leaves out. Timestamps use the time zone of your Jira account. After you
change it, a ticket shows the new zone once it changes.

## The trust boundary

The token is stored where **every other plugin in your workspace can read
`localStorage`**. Treat any installed plugin as trusted with it, use a
read-only personal token, and rotate it if that ever changes.

## The gateway route this plugin depends on

Search goes through `GET https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/search/jql`
with your token as a Bearer header. This is the documented gateway, but the
browser-usable shape is not: the `POST` variant answers `403 XSRF check
failed` for every request a browser makes with a personal token, and the
legacy `GET /rest/api/3/search` was removed by Atlassian (`410`). The `GET`
query-parameter form works today from both Thymer clients. If Atlassian ever
closes that route, links and sync stop updating (existing text stays as it
was); the fix would be a new transport in `src/jira.js`, nothing else.

A ticket with more than 20 comments also needs
`GET .../rest/api/3/issue/<key>/comment` on the same gateway.

## Switching it off

- **Jira: Clear token** (command palette or settings) deletes this device's
  token immediately; the plugin then sends no requests.
- Removing a query in the settings, or replacing it with `!jira-jql`, empties
  its result list in the note. The ticket records stay in the hidden store. The
  daily cleanup trashes the ones that nothing names.
- Uninstalling the plugin removes the code; the `localStorage` key goes with
  a browser-data clear or **Clear token** first.

## What was tested where

See [docs/probe-results.md](docs/probe-results.md) for the dated Stage 0
probe results and the CUJ 1–7 verification runs on Thymer web and desktop,
including what remains manual (mobile).

## Development

```bash
npm install
npm run build   # esbuild bundle into dist/plugin.js (committed; checked for staleness)
npm test        # node --test over test/*.test.js
npm run check   # strict tsc + stale-bundle check
node scripts/live-gate.mjs   # real-gateway reads only; needs JIRA_SITE + a token in .env
bash scripts/check-complete.sh  # the completion gate: all above, plus Stage-0 and CUJ 1–7 pass rows for web+desktop in docs/probe-results.md, each observed on the current code (Date cell `YYYY-MM-DD @<rev>`)
```
