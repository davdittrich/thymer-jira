# Feature request: plugin API for the "/" menu

Draft for owner review. Not posted.

## What

Add a plugin API that puts entries into the editor's "/" menu. A sketch:

```js
const entry = this.ui.addSlashCommand({
  label: "Embed ticket",
  icon: "ti-link",
  description: "Embed an issue from a tracker",
  onSelected(context) {
    // context.recordGuid   record the menu was opened in
    // context.lineGuid     line the menu was opened on
    // context.text         text typed after the command name
  },
});
entry.remove();
```

The context object gives the plugin the record and the line where the menu was opened. It also gives the text the user typed after the command. With these, a plugin can act on that line, for example replace it or insert lines after it.

## Why

I write a plugin that connects Thymer to an issue tracker. I want the user to type a short command on a line, for example the key of a ticket, and get that ticket inserted into the note. Typing "/" is the natural way to insert content in Thymer. I looked there first.

Plugins can add a command to the command palette. They cannot add one to the "/" menu. I ran two probes in a scratch note with real key events:

- **A plugin command does not appear in the "/" menu.** A plugin registered a command with `ui.addCommandPaletteCommand`. Typing "/" and then part of its label showed only the built-in "Search lines for ..." entry. The same label did appear in the command palette. The SDK type definitions list `addCommandPaletteCommand({ label, icon, onSelected })` and no "/" menu API.
- **A typed "/" trigger collides with the built-in menu.** I typed "/" followed by a word and a key such as ABC-123. The menu offered only "Search lines for ...". Enter opened the line link picker, and I had to press Escape. The plugin still received `lineitem.created` and `lineitem.updated` events for the line, so the text reaches the plugin, but the built-in menu takes the keystroke.

A typed command needs a first character that Thymer leaves alone. I tested twelve characters, one scratch note each. I typed the character, a key and Enter, then checked how Thymer saved the line:

- **Eleven characters leave the line as plain text.** For `!` `;` `%` `~` `=` `+` `$` `&` `^` `>` and `\` the note reads back as three text lines: the line before, the typed line with its literal text, and the line after. No Thymer menu takes Enter, and `>` does not make a quote.
- **One character loses the line.** For `|` the typed line and the line after it do not appear in the note.

I chose `!` from the eleven that work. The next section describes what I build on it.

A dropdown does not replace the menu either. The `ui.createDropdown` call takes a list of options and returns an object with `destroy()`. It gives the plugin no access to the text typed into its search field (SDK type definitions). It cannot stand in for the "/" menu.

## What I will do until then

Until Thymer offers a "/" menu API, I use a typed line command with the `!` prefix.

The user types `!jira ABC-123` on a line and presses Enter. The plugin replaces the line with a link to the ticket and embeds the ticket below it. The plugin acts on Enter only, never while the user types. At that moment it reads the line fresh, so a pause in the middle of typing never fires a command.

The `!` syntax is shared. A small registry lives on the page, and any plugin can join it. Each plugin registers command names, and a line has the form `!<name> <args>`. Each plugin runs only the names it registered itself. A line that holds only `!`, followed by Enter, lists every registered command of every plugin in a dropdown. Choosing one writes its name into the line. This way no plugin has to invent its own prefix, and two plugins do not fight over one.

For users who prefer the command palette, the plugin also adds the entry "Jira: Embed ticket...". It opens a dropdown with the ticket of the open note and the tickets the plugin already knows. A key the plugin has never seen cannot go through this dropdown, because the dropdown cannot read typed text. That key goes through `!jira ABC-123`.

This workaround has limits, and I want to state them plainly:

- The user must learn the `!` syntax. Nothing in Thymer teaches it.
- Nothing lists the commands while the user types. There is no menu, no filtering and no discoverability like the "/" menu offers. The `!` plus Enter list helps only after the user knows to try it.
- The palette dropdown cannot read typed text, so it never offers a new key.

The API below would remove all three limits.

## How

Add `ui.addSlashCommand({ label, icon, description, onSelected(context) })`. It returns a handle with a `remove()` method, like the handle that `addCommandPaletteCommand` returns. Thymer lists the entry in the "/" menu, filters it by the typed text, and calls `onSelected` when the user picks it. Before it calls `onSelected`, Thymer removes the typed "/" and the typed filter text from the line, so the plugin starts from a clean line.

My shared registry maps onto this API directly. It holds entries of the form `register({ name, description, run(args, line) })`. Each entry becomes one slash entry:

- `label` is the command `name`.
- `description` is the command `description`.
- `onSelected(context)` calls `run(args, line)`. `args` is `context.text`. `line` is the line identified by `context.lineGuid` in the record `context.recordGuid`.

With this mapping, the typed `!` prefix and its list are not needed. The "/" menu shows every registered command of every plugin in one place, and the user finds a command by typing "/" and a few letters.

Open questions for the Thymer team:

- Should `context.text` be the text after the command name, or the full filter text?
- Should two plugins be able to register the same label?
- Should the same entry also be callable from the command palette?
