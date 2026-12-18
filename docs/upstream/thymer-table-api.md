## What

Let plugins write native tables. `createLineItem` should accept the line types `table`, `table-row` and `table-cell` (and `table-column`, if Thymer needs it). `insertFromMarkdown` should turn a GFM table into those types too. A sketch:

```js
const table = await record.createLineItem(null, null, "table");
const row = await record.createLineItem(table, null, "table-row", null, { "my.key": "ABC-1" });
await record.createLineItem(row, null, "table-cell", [{ type: "text", text: "ABC-1" }]);
```

Plugins also need to know the shape: which parent each type takes, whether a cell holds segments or child lines, and what marks a header row.

## Why

I write a plugin that connects Thymer to an issue tracker. A user types a query on a line and gets the matching tickets back in the note. One row per ticket, with columns for key, summary and status, is the natural form. Today the plugin can only write that as a list.

The SDK type definitions list `table`, `table-row` and `table-cell` among the line types, but a plugin cannot create them. I ran one probe in a scratch note:

- **`createLineItem` returns null for every table type.** `createLineItem(null, null, "table", null, null)` returns null. The types `table-row`, `table-cell` and `table-column` return null too, both at the top level and under a `block` parent. The note gains no line. In the same batch, `ulist` and `block` return a line. The app code behind `createLineItem` has an allow list of line types, and the table types are not on it: `text task heading ascii-banner quote block olist ulist image file artifact ref transclusion query media`.
- **`insertFromMarkdown` writes a GFM table as plain text.** A two-row table with a header, with or without outer pipes and with alignment markers, comes back as `text` lines: `| Key | Summary |`, `| --- | --- |`, then one line per row. The note shows pipe characters, not a grid.
- **`insertFromHTML` writes a `<table>` as a code block.** It produces one `block` line with `props {language: "plaintext"}` that holds an ASCII box. Links inside it are not clickable.

Thymer's own demo content does contain tables, built from `table`, `table-row`, `table-column` and `table-cell` lines. So the editor supports them. Only the plugin API refuses them.

## What I will do until then

The plugin writes query results as a list: one link line per ticket, with the ticket embedded below it. The table form waits for this API. I will not ship pipe text or an ASCII box in its place, because one looks broken and the other loses the links.

## How

- Allow the table line types in `createLineItem`, with the same `properties` argument as other types, so a plugin can tag a row.
- Document the parent rules and the cell content model in the type definitions.
- Optionally, map GFM tables to table lines in `insertFromMarkdown`.
