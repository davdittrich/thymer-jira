# Jira for Thymer

Read-only Jira Cloud in Thymer. Paste an issue key or URL and it becomes a
live link. Put a JQL query on a note and the note lists the matching tickets,
as links or as a table. The plugin only reads from Jira. It never writes back.

What you can do with it:

- **Paste a key or URL.** `DEMO-123` or `https://example.atlassian.net/browse/DEMO-123` turns into a link whose text follows your template.
- **Embed a ticket.** Type `!jira DEMO-123` or run **Jira: Embed ticket…** to add the link and, at a higher level, a card with the ticket's fields.
- **List a query.** Type `!jira-jql project = DEMO` on a note. The note then holds one link for each matching ticket.
- **Show a query as a table.** Type `!jira-table project = DEMO` instead. The note then holds one table with a row for each ticket.
- **Stay current.** Changed tickets update when you open a Jira page or run **Jira: Refresh now**.

This guide covers version 0.3.0.

## Install

A plugin runs with your access to the workspace, so read the code before you
install it. The easiest route is the GitHub address. Thymer reads the manifest
[`thymer-plugin.json`](thymer-plugin.json) and fetches the built files from this
repository.

1. Open the Command Palette in Thymer and run **Plugins**.
2. On the tab **Global Plugins**, select **Add plugin**, then **Install from URL…**.
3. Paste `https://github.com/davdittrich/thymer-jira`.
4. Select **Load Plugin**, review the details, then select **Install**.

To update, select **Check for updates** in the same panel. Your token lives in
`localStorage`, outside the plugin files, so an update never touches it.

## First setup (per device)

Each device keeps its own token. Do these steps once on every device.

1. Run **Jira: Settings** from the Command Palette. You can also click the
   Jira item in the status bar.
2. Enter your **Site**, for example `example.atlassian.net`. A full URL works
   too: the plugin keeps only the hostname.
3. Enter your **API token** (see below), then select **Test connection**.
4. If the test says it could not look up the cloud ID, open
   `https://<your site>/_edge/tenant_info` in a browser. Copy the `cloudId`
   value into **Cloud ID** and select **Test connection** again. Thymer tries to
   look it up, but the browser blocks that lookup (CORS) on both probed clients.
   A passing test shows "Connected as" and your name, and it stores the cloud ID.
5. Select **Save**. Until you do, pasted keys do not convert and nothing syncs. On
   a further device with the same site, a passed test is enough.

A second device without a token shows "needs token" and sends no requests until
you enter one there. It still shows every link and record the first device
synced, because Thymer carries those.

### Getting a token

Create one at `id.atlassian.com`, under Security, **API tokens**. Use
Atlassian's personal API token, not OAuth. Give it read access to the projects
you sync and nothing more.

### The settings panel

| Field or button | What it does |
| --- | --- |
| **Site** | Your Jira Cloud host, such as `example.atlassian.net`. |
| **API token** | Stored on this device only. Leave it empty on a later Save to keep the stored one. |
| **Cloud ID** | Filled by **Test connection**, or paste it. Each cloud ID belongs to one site. |
| **Template** | The link text. A live preview sits below it, and shows an example until a ticket has synced. See [Link format](#link-format-the-template). |
| **Default level** | The level of a query or `!jira` line that does not name one. The factory value is `minimal`. |
| **Fields per level** | The Jira fields each level adds to the one below it. Names or IDs, comma-separated. A field whose name holds a comma shows as its ID. |
| **Queries** | One row for each query: **JQL**, **Level**, the result **Note**, and the **Form**: `list` or `table`. A line command sets the form. |
| **Use the open note** | Points a row at the note that was open when you opened Settings. |
| **Remove**, **Add query** | Delete a row, or add an empty one. |
| **Test connection** | Checks the site and token with `GET /myself` and stores what passed. If the cloud ID lookup fails, copy `cloudId` from `https://<your site>/_edge/tenant_info` into **Cloud ID** and test again. |
| **Clear token** | Deletes this device's token. |
| **Save** | Stores the settings. It needs a site and a token. |

Save refuses a query that lacks its JQL or its note, and two queries on one
note. A field name that Jira does not know is refused by name. An ID shaped like
`customfield_10042` that is missing from the site's list stays as typed, with a
warning.
Save also refuses when the site, template, default level or fields were changed
in another panel or on another device: reopen Settings, then make your change
again.

## Using it

### Paste a key or URL

Paste or type an issue key such as `DEMO-123` into any note line. After 1.5
seconds without typing, the plugin looks the ticket up and replaces the key
with a link. It converts:

- bare keys in text, and
- URLs of the form `https://<your site>/browse/DEMO-123`.

A ticket link that you copy and paste becomes a link again when its text holds
the ticket key.

The link shows your template, for example `DEMO-123 Fix the login bug (In
Progress)`. A click opens the ticket in Jira. A paste makes the link only, with
no card below it. The key must be in capital letters here.

A word that looks like a key but is not a ticket, such as `UTF-8`, stays plain
text. The plugin does not ask Jira about it again for ten minutes. A key inside
a longer URL of another site stays untouched.

### Embed a ticket: `!jira`

Type `!jira DEMO-123` on an empty line and press Enter. The line becomes the
ticket's link. At level `extended` or `complete` the plugin also embeds a card
with the ticket's record below it. At `minimal`, you get the link line only.
The key may also be in small letters: `!jira demo-123` works too.

Add a level to choose it for this ticket: `!jira DEMO-123 extended`. The ticket
then keeps that level while its line exists. Any prefix of a level word works:

| You type | Level |
| --- | --- |
| `!jira DEMO-123` | the **Default level** from Settings |
| `!jira DEMO-123 m` | `minimal` |
| `!jira DEMO-123 e` | `extended` |
| `!jira DEMO-123 c` | `complete` |

If the line already has a card from an earlier embed, `!jira KEY m` removes it.
Older lines at `minimal` keep their card until you embed them again.

Wrong arguments leave the line alone and show a hint on the status bar.

**Jira: Embed ticket…** does the same from the palette. Type something in the
note first: the command writes at the line you edited last. It lists the tickets
the plugin already knows and writes the one you pick, at the default level. A
ticket it does not know yet needs `!jira KEY`.

### List a query on a note: `!jira-jql`

Type a query on a line of a note and press Enter:

```text
!jira-jql project = DEMO AND sprint in openSprints()
```

The line turns into a code line. The note then gets a list at its end, with
one link for each ticket in query order. At `extended` or `complete`, the
ticket's record sits embedded below each link. At `minimal`, a ticket shows its
link line only.

Put a level word first to pick one:

```text
!jira-jql complete project = DEMO
!jira-jql e project = DEMO
```

The level words are `minimal`, `extended`, `complete` and `default`. Any prefix
works: `m`, `e`, `c` or `d`. Without a level word, the query uses `default`.
That means the **Default level** from Settings.

Rules to know:

- A note holds one query. A second `!jira-jql` or `!jira-table` replaces the first.
- The list sits below a marker line, `— Jira query results (updated by the plugin) —`. Your own lines above the marker stay yours, and the plugin never touches them.
- After you save a new or changed query, this device runs a round at once and fills the note.
- Settings shows the same queries. There you can edit one, remove one, or point it at the open note.

### Show a query as a table: `!jira-table`

```text
!jira-table project = DEMO AND sprint in openSprints()
!jira-table extended project = DEMO
```

The command works like `!jira-jql`, with the same level words. The note gets one
native table below the marker line instead of a list: a header, then one row for
each ticket in query order. The first column links to the ticket. Each field of
the query's level has a column, except the description and the comments.

Rules to know:

- The plugin owns the table. When a ticket changes, it replaces the whole table, so an edit in a cell is lost.
- The plugin replaces and deletes only the table that it made. A table of your own stays, also under the marker line.
- If the app stops while the plugin writes a table, one extra table can stay in the note. You can delete it.
- A table shows at most 199 tickets. The status bar names how many are not shown.
- If Jira does not return a ticket of the query, the table stays as it was, and the status bar says so.
- A switch between `!jira-jql` and `!jira-table` empties the old results first. A note never holds both.
- The links in the table do not use your template.
- A renamed status or person shows once the ticket itself changes in Jira.

### Peek at a ticket

**Jira: Peek ticket** opens the ticket's record in a split panel beside the open
note. It works when the note shows exactly one ticket, through a link or a
query result. With none, or with several, the status bar says so.

## Detail levels

A level decides which Jira fields the plugin requests, so a lower level costs
less data. These are the defaults:

| Level | Fields it adds | What a note shows |
| --- | --- | --- |
| `minimal` | key, title, status | the link line only |
| `extended` | priority, assignee, description | the link line and the embedded ticket record |
| `complete` | comments | the same, with the comments in the record |

Edit the fields of each level in Settings, under **Fields per level**. A level
lists only what it adds, and a level includes everything below it.

Where the level comes from:

- A query row uses its own level, or the **Default level** when the row says `default`.
- A `!jira` line with a level pins that level for its ticket.
- A ticket that several queries or pins name takes the highest of their levels.

The plugin keeps each ticket once, in a hidden "Jira tickets" collection that
the sidebar does not show. The record holds the fields, the description and the
comments in marked parts. The plugin rewrites a part that changed or that left
the level: the part is emptied when the plugin next stores the ticket. The embed
below a link is a view of that record.

The comments part holds the newest comments that fit, within about 10,000
characters, and says how many older ones it leaves out. Timestamps use the time
zone of your Jira account. After you change it, a ticket shows the new zone
once it changes.

## Link format: the template

Link text follows your template of `%token%` placeholders, with a live preview
in Settings. The default is `%key% %summary% (%status%)`. Tokens ignore case.

| Token | Renders as |
| --- | --- |
| `%key%` | the issue key, `DEMO-123` |
| `%summary%` | the issue title |
| `%status%`, `%statuscategory%` | the status and its category |
| `%issuetype%`, `%priority%`, `%resolution%` | type, priority, resolution names |
| `%assignee%`, `%reporter%` | display names |
| `%fixversion%` | fix versions, comma-joined |

An empty field renders as nothing. An unknown `%...%` token renders as itself,
and Save warns about it.

## Commands

### Command Palette

| Command | What it does |
| --- | --- |
| **Jira: Refresh now** | Runs a round at once. It skips only the ten-minute age check. |
| **Jira: Settings** | Opens the settings panel. |
| **Jira: Add a query…** | Opens the settings panel, where you add queries. |
| **Jira: Embed ticket…** | Lists the known tickets and writes the one you pick at the line you edited last. |
| **Jira: Peek ticket** | Opens the record of the ticket on the open note in a split panel. |
| **Jira: Clear token** | Deletes the token of this device. |

### Line commands

Type the command alone on a line and press Enter. A pause while you type never
runs it.

| Command | What it does |
| --- | --- |
| `!jira KEY [level]` | Writes the ticket's link, plus the card at `extended` or `complete`. |
| `!jira-jql [level] JQL` | Sets the query of the note and shows its tickets as a list. |
| `!jira-table [level] JQL` | Sets the query of the note and shows its tickets as a table. |
| `!` | Lists every line command of every plugin. |

## When data refreshes

A refresh round updates changed tickets, link titles and query lists. It starts
when:

- you open or focus a page that holds Jira data (a link, an embed, or a query's result note), and the last round is ten minutes old or more; or
- you run **Jira: Refresh now**, which ignores the age; or
- you save a new or changed query (`!jira-jql`, `!jira-table` or Settings), or a changed site, template, default level or field list, or you save a configuration change while a round runs. The device that saved runs one round, which ignores the age.

A Save that changes none of these, such as a new token alone, reloads the
plugin on no other device. It starts a round only when one is due.

A page without Jira data sends nothing. Requests go out one at a time, with a
short gap between them. After a gateway error, the plugin pauses, and a manual
refresh tells you until when. After a rejected token (401), it sends nothing
until a token passes **Test connection**, you select **Save**, or the plugin
reloads.

A query that matches more than 500 tickets lists the first 500, keeps the lines
that the note already has, and says so on the status bar. A table shows the first
199 and keeps no others.

Once a day, a round also checks every known ticket. A ticket that Jira no
longer returns gets ` (not found)` on its link. A later
daily round trashes a ticket record once two daily rounds in a row on the same
device, with no plugin reload between them, found that no link, result line,
result table or embed names it. One round trashes at most 10. A ticket that
leaves a query loses its line or its row in that note in the next round.

## The status bar

The plugin adds one item to the status bar. It shows what happened last, then
steps aside.

| Part | Behaviour |
| --- | --- |
| Label | The message shows in full for 8 seconds, then disappears. |
| Icon | A ticket after a success or when idle. A warning triangle after a problem, until the next message. |
| Tooltip | Hover for the full text of the last message, also after the label has gone. |
| Click | Opens the settings panel. |

Usage hints, such as a wrong `!jira` argument or "a refresh is already
running", change the label only. The icon and tooltip stay as they were, so a
standing warning keeps its reason.

A message about one query names it by its JQL, as `query "…"`, cut after 40
characters. When a round has more than one problem, the status bar shows the
last failure and ends with `(and N more)`. A notice that a limit cut a result
shows only when nothing failed.

Messages you will meet most often:

| Message | Meaning and fix |
| --- | --- |
| `Jira: ready` | A token and a site are stored. No round has run yet. |
| `Jira: needs token — open settings.` | This device has no token. Do the first setup. |
| `Jira: no site is saved — open Jira settings and select Save.` | A token is stored, but Save has not stored a site yet. Nothing syncs until you select Save. |
| `Jira: the stored token belongs to a different site — open settings.` | The token and the saved site differ. Enter the site and a token for it, select **Test connection**, then **Save**. |
| `Jira: refreshing…` | A round is running. |
| `Jira: refreshed at <time>` | The last round finished without an error. |
| `Jira: the note of query "…" no longer exists — open Jira settings and remove the query or choose another note` | The note of a query was deleted. Do what the message says. |
| `Jira: token rejected — open Jira settings and enter a new token.` | Jira answered 401. Enter a new token. |
| `Jira: no connection to the Jira gateway — check the network and try again.` | The device is offline or the gateway is unreachable. |
| `Token cleared on this device.` | **Clear token** ran. |

## Limits and known gaps

- **Minimal cards.** Before 0.2.0, a ticket at `minimal` still got a card. Query results drop those cards at the next refresh. A `!jira` line keeps its card until you embed it again at `minimal`, or delete the card.
- **Tables.** A table holds at most 199 tickets, because Thymer drops the rows past 200 when it imports one.
- **One query for each note**, and one note for each query row.
- **Comments.** A ticket with more than 20 comments needs one extra request.
- **Read only.** The plugin cannot create, edit or comment on a ticket.
- **Cloud only.** It reads Jira Cloud through `api.atlassian.com`.
- **Cloud ID.** The automatic lookup fails in the browser, so you paste it once for each device.

## The trust boundary

The token is stored where every other plugin in your workspace can read
`localStorage`. It sits there under `davdittrich.jira.auth`, and never in the
shared plugin configuration. Treat any installed plugin as trusted with it, use
a read-only personal token, and rotate it if that ever changes.

## The gateway route this plugin depends on

Search goes through `GET https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/search/jql`
with your token as a Bearer header. This is the documented gateway, but the
browser-usable shape is not. The `POST` variant answers `403 XSRF check
failed` for every request a browser makes with a personal token. Atlassian
removed the legacy `GET /rest/api/3/search` (`410`). The `GET` query-parameter
form works today from both Thymer clients. If Atlassian ever closes that route,
links and sync stop updating and existing text stays as it was. The fix would
be a new transport in `src/jira.js`, nothing else.

A ticket with more than 20 comments also needs
`GET .../rest/api/3/issue/<key>/comment` on the same gateway.

## Switching it off

- **Jira: Clear token** (palette or Settings) deletes this device's token at once. The plugin then sends no requests.
- Removing a query in Settings, or replacing it with `!jira-jql` or `!jira-table`, empties its results in the note. The ticket records stay in the hidden store, and [a later daily round](#when-data-refreshes) trashes the ones that nothing names.
- Uninstalling the plugin removes the code. The `localStorage` key stays until you run **Clear token** first or clear the browser data.

## What was tested where

See [docs/probe-results.md](docs/probe-results.md) for the dated Stage 0 probe
results and the CUJ 1–7 verification runs on Thymer web and desktop, including
what remains manual (mobile). The CUJ rows date from 0.2.0. Version 0.3.0 passed the
unit tests, and separate live probes checked how Thymer handles tables and moved or
copied links. The full live run on 0.3.0 is still to come.

## Development

```bash
npm install
npm run build   # esbuild bundle into dist/plugin.js (committed; checked for staleness)
npm test        # node --test over test/*.test.js
npm run check   # strict tsc + stale-bundle check
node scripts/live-gate.mjs   # real-gateway reads only; needs JIRA_SITE + a token in .env
bash scripts/check-complete.sh  # the completion gate: all above, plus Stage-0 and CUJ 1–7 pass rows for web+desktop in docs/probe-results.md, each observed on the current code (Date cell `YYYY-MM-DD @<rev>`)
```
