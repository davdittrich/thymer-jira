# Spec: thymer-line-commands, a shared line-command package for Thymer plugins

*   **Status:** Draft, revised after review rounds 1 to 7, two adversarial reviews and an architecture review. Not approved.
*   **Ticket:** thymer-jira-kvl7.66.
*   **Date:** 2026-12-18.
*   **Provenance:** the owner made each decision marked "decided" on the date it carries; the ticket records it. This draft proposes every other decision. The ticket's comments record the evidence gathered outside the repository (the window probe, `gh repo view`, the TypeScript scratch test).
*   **Terms:** `GLOSSARY.md` defines the domain words this spec uses (copy, live copy, registry, handler and more). The package readme carries the same line-command terms.
*   **Decision record:** `docs/adr/0001-shared-line-command-handler.md`.
*   **Citations:** `path:line`; a bare `:N` repeats the path cited just before it. The Thymer SDK types live at `docs/reference/thymer-types.d.ts`, shortened below to `types.d.ts`.
*   **References:** a reference in parentheses names a section heading, then a bullet label after a colon, for example (Handler and claims: Claims).

## Problem Statement

The Jira plugin has a line-command protocol: a line whose whole text is `!name args`, ended with Enter, runs the command `name`. A line holding only `!` lists every command of every plugin. The protocol was written so that any Thymer plugin can bundle it. All copies share one registry in the window, so two plugins never fight over a name or open two lists.

Today the protocol lives inside the Jira plugin's source. The owner has other Thymer plugins (diagram, LanguageTool, Vikunja sync) that could offer their own `!` commands. Each would have to copy the file, and copies drift. A fix in one plugin, such as the recent guard that keeps commands off a plugin's hidden lines, would not reach the others.

A shared file alone does not stop drift at runtime. Each copy today runs its own listener by its own rules. A plugin that ships an older copy keeps the older rules for its commands, even in a window where a newer copy exists. Each copy also reads the line again at every Enter, so four plugins cost four reads per Enter.

## Solution

The protocol moves into its own small package, `thymer-line-commands`, in its own public GitHub repository. Each plugin pins a tagged version in its `package.json` as a Git dependency and bundles the module into its own `dist/plugin.js` at build time. Users install nothing extra: Thymer has no plugin dependencies, so every plugin still ships as one file.

In one window, all copies share one registry. The registry holds one handler, the code of the newest copy. Each copy keeps only a small frozen part: the join, the election of the handler, the departure, and a listener, `register` and `claimsLine` that each make one guarded call to the handler. Every rule of an Enter, a registration, a departure and `claimsLine` therefore lives in the newest code, and a fix reaches every plugin's commands as soon as one installed plugin ships it. One exception: a pick follows the handler that opened its list. The handler claims each Enter once and ignores the copies that pass it later, so an Enter costs one line read, whatever the number of plugins. An unloaded plugin hears no events, so its listener blocks nothing; its record stays until it or the window reloads (Risks & Mitigations).

## Goals & Non-Goals

Goals:

*   The Jira plugin builds from the tagged package and holds no local copy of the module.
*   The package's tests pass. Seam 1 is the package interface with a fake Thymer host; seam 2 is two separately bundled copies in one window (Testing Decisions).
*   A second plugin adopts the package with one dependency line and one import.
*   In a window with several copies, each Enter runs once, through the newest code, with one line read. Seam 1 counts the reads.

Non-goals:

*   Adopting the package in the diagram, LanguageTool and Vikunja-sync plugins. Each is its own later change in its own repository.
*   Publishing to the npm registry.
*   CI for the new repository.
*   Behaviour changes beyond the module changes listed under Implementation Decisions.
*   A status channel in the package: commands keep reporting their own errors through their plugin.
*   A runtime plugin, an install step for users, or any change to Thymer manifests.

## Proposed Architecture

This section owns every rule of the module. Implementation Decisions records each decision's status and points here.

### Package and window

*   **Package:** one module, `linecommands.js`, that imports nothing.
*   **Plugin bundle:** each plugin's esbuild bundle holds exactly one copy.
*   **Window:** one registry on `globalThis` under `Symbol.for("thymer.lineCommands")`. A read-only probe of the desktop app on 2026-12-18 found one default JavaScript context, no iframes, and globals from several separate plugins on that one window. Plugins therefore share one `globalThis`.

### Shapes

```js
/** @typedef {{ plugin: string, workspace: string, data: DataAPI, ui: UIAPI,
 *   write: (lineGuid: string, text: string, expected?: PluginLineItemSegment[]) => Promise<unknown>,
 *   isHidden?: (collectionGuid: string | null) => boolean,
 *   handler: Handler, gone: boolean, off: () => void }} Copy */
/** @typedef {{ name: string, description: string,
 *   run: (args: string, line: PluginLineItem) => unknown,
 *   copy?: Copy }} Command */   // copy is absent only on a command left by the unreleased build
/** @typedef {{ version: number,
 *   handle: (ev: PluginEventLineItem, copy: Copy) => Promise<void>,
 *   act: (ev: PluginEventLineItem, line: PluginLineItem, copy: Copy) => Promise<void>,
 *   claims: (segments: PluginLineItemSegment[], copy: Copy) => boolean,
 *   register: (copy: Copy, cmd: { name: string, description: string, run: Command["run"] }) => boolean,
 *   leave: (copy: Copy) => void }} Handler */
/** @typedef {{
 *   commands: Map<string, Command>,
 *   copies: Map<string, Copy>,
 *   handler: Handler | null,
 *   claimed: Map<string, number>,
 *   list: { dropdown: PluginDropdown, copy: Copy } | null }} Registry */
```

The copy record is the copy's identity: a command, the open list and the registry's `copies` map all point at it, so every departure test is one object comparison. The name clash in `register` compares plugin guids instead, so that a reloaded plugin replaces its own command. `workspace` comes from the plugin's `getWorkspaceGuid()` (`types.d.ts:25`), because a plugin guid is unique only within one workspace (`types.d.ts:14`).

### Liveness

A copy record is **live** for an asking copy while it is not `gone`, is still its plugin's record in `copies`, and has the asking copy's `workspace`. The asker is the record whose call reached the handler: at an Enter the one that passed it; at `register` or `claimsLine` the caller; at a pick the owner of the open list. Liveness is registry state, not proof that the plugin is still loaded: a plugin that unloads without `off()` stays live until it reloads, the window reloads or the workspace changes.

Every handler rule asks this one question. A command counts only while its copy record is live: it runs, appears in a list, can be picked, answers `claimsLine` and holds its name only then. A command without a copy record is never live. `leave` therefore only frees memory and closes a list; no rule depends on it.

### Copy code (frozen at version 1)

Each copy runs only this code of its own, inside `createLineCommands(deps)`. Every free name except `HANDLER` comes from `deps`. `HANDLER` is a fresh handler object per call, built from the module's handler methods and `VERSION`. Every copy's handler therefore has its own identity. `me` is the copy record.

```js
/** @type {Copy} */ const me = { plugin, workspace, data, ui, write, isHidden, handler: HANDLER, gone: false, off };
/** @type {string | null} */ let id = events.on("lineitem.created", async (ev) => {
  try { await reg.handler?.handle(ev, me); } catch {}
}, { collection: "*" });
const g = /** @type {any} */ (globalThis);
/** @type {Registry} */ const reg = (g[Symbol.for("thymer.lineCommands")] ??= {});
reg.commands ??= new Map(); reg.copies ??= new Map(); reg.claimed ??= new Map();
reg.handler ??= null; reg.list ??= null;
function elect() {
  /** @type {Handler | null} */ let best = null;
  for (const c of reg.copies.values())
    if (c.workspace === workspace && (!best || c.handler.version >= best.version)) best = c.handler;
  reg.handler = best;
}
function off() {
  me.gone = true;
  if (id !== null) try { events.off(id); id = null; } catch {}
  try { reg.handler?.leave(me); } catch {}
  if (reg.copies.get(plugin) === me) reg.copies.delete(plugin);
  elect();
}
const prev = reg.copies.get(plugin);
if (prev) try { prev.off(); } catch {}
reg.copies.delete(plugin); reg.copies.set(plugin, me);
elect();
return {
  register(cmd) { try { return !me.gone && reg.handler?.register(me, cmd) === true; } catch { return false; } },
  claimsLine(segments) { try { return !me.gone && reg.handler?.claims(segments, me) === true; } catch { return false; } },
  off,
};
```

Notes on the frozen code:

*   The `{ collection: "*" }` option: without it a collection plugin hears only its own collection (`types.d.ts:1856-1858`).
*   The `try` around the listener's call also catches a code path that throws before its first `await`.
*   The join subscribes before it touches the registry, so a throwing `events.on` leaves no registry key and no new field behind. The listener reads `reg` only when an event arrives, after the join has finished.
*   A join that finds its own plugin's record calls that record's `off`: a reload that skipped `off()` removes the old listener, marks the old record gone and frees its commands and list. A late `off()` of the old instance then changes nothing.
*   `off()` can run any number of times. A throwing `events.off` keeps `id`, so the next `off()` tries again; a throwing `leave` leaves only dead memory, because liveness and not `leave` decides every rule.
*   One rule, `elect`, makes the choice: among the copy records of the caller's workspace, the highest version wins, and on a tie the latest in map order; with no such record the result is `null`. The join and `off()` both run it, never an Enter, so the installed handler always belongs to a record in `copies`. A reload that skipped `off()`, even a rollback to a lower version, drops the old instance's handler. A plugin that unloads without `off()` keeps its record, so its handler can stay installed: handler methods take all state from their arguments and the registry, so that code still works (Risks & Mitigations).
*   The copy record holds no `events`, so no handler version can ever add a listener; every later rule works from `lineitem.created` alone.
*   Every consumer's strict `tsc` checks the copy code (Consumer change in the Jira plugin: Type checking), so it casts `globalThis` and types its locals.

### Handler

The handler parses a line with one rule, shared by `act` and `claims`: the line must consist only of plain-text segments, and their joined text must read `!name` or `!name args` (today's `textOf`, `src/linecommands.js:36-45`). Any other line, a text segment followed by a link included, is no command.

At each event (`handle(ev, copy)`):

1.  It returns for a non-local event, for an event without `lineItemGuid` (the new line's guid) and for a copy that is not live. It also returns for a created line whose `type` a key press never makes (`types.d.ts:2685`): `transclusion` `ref` `query` `image` `file` `media` `artifact` `table` `table-row` `table-cell` `app` `gplugin` `document` `error`. Plugin code creates such lines next to a command line, for example the Jira embed's transclusion (`src/store.js:951`, noted at `plugin.js:154`). Every line type a user types into still counts (`text`, `task`, `ulist` and `olist` included), and so does an event without a type.
2.  It prunes `claimed` (Handler and claims: Claims). A hit on `lineItemGuid` means another copy passed this Enter already, so it returns. Otherwise it records the guid as in flight. Steps 1 and 2 run before the first `await`, so in the window's one thread two copies can never both take one Enter. When the Enter ends, in a `finally`, the entry gets the time it ended.
3.  It takes the command line as `ev.afterGuid ?? ev.parentGuid` and returns when both are null. It returns when any live copy's hidden predicate answers "hidden" for the event's collection; each predicate runs in its own `try`, and a throw counts as not hidden. Otherwise it reads the command line once through `copy.data`. It then hands the event, the line and the copy to the `act` of the handler installed at that moment, and returns when none is installed. The rules after the read therefore come from the handler installed when the read ends, even when a newer copy joined during the read.

After the read (`act(ev, line, copy)`):

1.  It returns when the line is gone, or when `ev.recordGuid` is set and the line no longer sits in that record: a line moved into another record during the read runs nothing.
2.  A known name whose command's copy record is live runs that command, whichever plugin registered it. `act` awaits the run, so the claim stays in flight until the run ends.
3.  A lone `!` opens a command list holding every command whose copy record is live, and closes the open one. The list opens through the `ui` of `copy` when that record is live, else through the current record of `copy`'s plugin; with neither, it opens nothing. With no live command, or with no panel element to anchor it, no list opens and the open one stays (today's rules, `src/linecommands.js:68-72` with `:99`, and `:76-78`). Each `destroy` runs in a `try`. The list keeps the line's segments as it read them.
4.  A pick acts only while its list is the open one. It closes the list and re-reads the line through the picked command's copy. It writes `!name` only while the command is still registered under its name, its copy record is live, and the line still sits in the same record; otherwise it writes nothing. It calls the picked command's writer with the segments the list kept as `expected`, inside a promise chain, so a writer that throws or rejects is caught. A writer that honours `expected` refuses when the line changed at any time after the list opened. Today the pick writes through the listing copy's writer, which compares against a read made at pick time, so an edit made while the list was open is overwritten (`src/linecommands.js:81`, `src/store.js:573-577`).

At a registration (`register(copy, cmd)`): it returns `false` for a copy that is not live, for a `name` that is not a string inside the grammar `[a-z][a-z0-9-]*`, for a `run` that is not a function, and for a name whose command has a live copy record of another plugin. Otherwise it stores `{ name, description, run, copy }` under the name, and no other field of `cmd`, replacing any command whose copy record is of the same plugin or not live, and returns `true`.

At a claim check (`claims(segments, copy)`): it returns true only for a line that the parse rule reads as `!name` or `!name args`, with `name` a command whose copy record is live. It returns false for a lone `!` and for every other line.

At a departure (`leave(copy)`): it deletes each command whose `copy` is this record and closes the list only while its `copy` is this record. It keeps the claims. A second `leave` of one record finds nothing to remove. The frozen `off()` then removes the copy record and elects the handler.

## Alternatives Considered

How the module reaches each plugin:

*   **A copy in each plugin.** No setup. Rejected: this is the drift the spec removes.
*   **Copies plus a drift-check test.** Rejected: it detects drift but fixes nothing, and each repository would need to see the others.
*   **A vendored file or a Git submodule.** Rejected. A vendored file is a copy under another name. A submodule pins a commit without a version name and needs a recursive clone.
*   **The npm registry.** Rejected: it needs a publish account, two-factor setup and a package name, all for one file.
*   **An npm workspace.** Rejected: it moves four separate public repositories into one.
*   **A runtime shared plugin.** Rejected. Every user would install and update a second plugin. Thymer gives plugins no dependency field and no load order (`types.d.ts:415-451` and `:2274-2306` return configuration and code handles), so a plugin could not count on it being loaded first. Plugins can reach each other's objects through the shared `globalThis`, but the shared code would then rest on one plugin's uptime.
*   **A Git dependency on a tagged public repository (chosen, decided 2026-12-18).** One owner and one test suite; a version name per release; no account. Cost: one tag per release and a network fetch on the first install.

How copies in one window share the work:

*   **Each copy runs its own commands (today's design).** Rejected: an older copy keeps its older rules, and each Enter costs one read per copy.
*   **A stored dispatcher with handover.** The newest copy installs the one listener and hands it over in `off()`. Rejected: a plugin whose `onUnload` never reaches `off()` takes the only listener with it.
*   **An election at each Enter.** Every copy computes the newest copy, and only that copy acts. Rejected: the record of a plugin that skipped `off()` can win the election after its plugin unloads, and then nobody acts.
*   **An election among the copies that heard this Enter.** Rejected: it needs every plugin to hear an event in the same tick. The SDK says handlers run "synchronously, in order, for each event" (`types.d.ts:1891-1892`), but it says nothing about order across plugins.
*   **A shared handler, with rules in each copy's listener.** Rejected in round 3: a newer copy could not fix the listener's rules (the claim, the filters, the pruning).
*   **A shared handler, with registration and departure frozen in each copy.** Rejected in round 5: the ownership rules of `register` and `off()` (which command, which list) could never be fixed after version 1.
*   **Handler replacement inside the handler's `leave`.** Rejected in round 6: a broken `leave` would keep its own handler installed for good. The choice now sits in frozen code.
*   **Correctness that rests on `leave`.** Rejected after the second adversarial review: a `leave` that threw left a departed plugin's commands running and their names reserved. Liveness of the copy record now decides every rule, and `leave` only frees memory.
*   **Separate install rules at the join and in `off()`.** Rejected after the first adversarial review: the join kept the handler of a record it had just replaced, so a reload that rolled back a version left a dead handler installed for good. One election over the copy records, run at both points, cannot keep a handler without a record. It costs one walk over at most a few records at a join or a departure, never at an Enter.
*   **A shared handler behind frozen copy code (chosen, decided 2026-12-18).** One election at each join and departure, never at an Enter, and no handover. Every rule of an Enter, a registration, a departure and `claimsLine` lives in the newest code; the join, the election, the departure and three guarded wrappers stay frozen. An unloaded plugin hears nothing (`types.d.ts:959-960`). Trade-off: today a dead copy's commands never run, because only their own copy's listener runs them. Under the shared handler, a plugin that unloads without reaching `off()` leaves commands that other copies' events still run.

## User Stories

1. As a Thymer user, I want to type `!name args` in any note and press Enter, so that a plugin runs that command on the line.
2. As a Thymer user, I want to type a lone `!` and press Enter, so that I see one list of every command of every installed plugin.
3. As a Thymer user, I want exactly one list to open for a lone `!`, even with several plugins installed, so that the screen does not fill with duplicate dropdowns.
4. As a Thymer user, I want to pick a command from the list, so that `!name` is written into my line and I only add the arguments.
5. As a Thymer user, I want a command to run only when I press Enter, so that a pause while typing never fires it.
6. As a Thymer user, I want a line whose command changed it to never run again, so that reopening or syncing a note does not repeat a command.
7. As a Thymer user, I want a command to run only on my own local edit, so that a line synced from another device does not run it a second time.
8. As a Thymer user, I want commands never to run on lines a plugin writes into its own hidden records, so that a plugin's stored data never triggers a command.
9. As a Thymer user, I want the list never to open on a plugin's hidden lines, so that a stored `!` never opens a dropdown.
10. As a Thymer user, I want a text that is not a command (for example `! note`, `!Name`, `x !name`) to stay plain text, so that ordinary writing is never taken as a command.
11. As a Thymer user, I want an unknown command name to do nothing, so that a typo does not break my note.
12. As a Thymer user, I want my installed plugins to keep working together when they ship different versions of the package, so that updating one plugin breaks no other plugin.
13. As a Thymer user, I want the newest installed version to handle every command, so that a fix shipped by one plugin protects the commands of all plugins.
14. As a Thymer user, I want an Enter to cost one line read whatever the number of plugins, so that typing stays fast.
15. As a Thymer user, I want commands to keep working when one plugin fails or unloads, so that one broken plugin does not disable the others.
16. As a Thymer user, I want removing a plugin to remove its handler when its unload reaches `off()`, so that a broken plugin stops affecting the others once I remove it.
17. As a plugin author, I want to add the protocol with one dependency line and one import, so that I do not copy and maintain the file myself.
18. As a plugin author, I want to register a command with a name, a description and a run function, so that the list shows it and Enter runs it.
19. As a plugin author, I want `register` to return `false` for a name another plugin already holds or a name outside the grammar, so that I can tell my user once and pick another name.
20. As a plugin author, I want registering my own name again to replace my command, so that a hot reload does not leave a stale command.
21. As a plugin author, I want `claimsLine(segments)` to tell me whether a line belongs to any plugin's command, so that my other line handlers (such as a paste converter) leave it alone without a second parser.
22. As a plugin author, I want a pick of my command written through my own writer, so that the package never writes into records my writer must guard, whichever plugin heard the Enter first.
23. As a plugin author, I want a writer that rejects to cause no unhandled rejection, so that my own error handling stays optional.
24. As a plugin author, I want to pass a predicate for my hidden collections, so that no command runs and no list opens on my hidden lines.
25. As a plugin author, I want a predicate that throws to affect only that one check, so that one plugin's bug does not stop the commands of every plugin.
26. As a plugin author, I want `off()` to remove my listener, my commands, my copy record and my open list, so that unloading my plugin leaves nothing behind.
27. As a plugin author, I want the package to import nothing, so that bundling it adds no other code to my plugin.
28. As a plugin author, I want the package's JSDoc types checked by my own `tsc` run against my Thymer SDK types, so that a wrong call fails my `npm run check`.
29. As a plugin author, I want to pin an exact tag, so that my build is the same on every machine and an update is a deliberate change.
30. As a plugin author, I want my bundle to hold exactly one copy of the module, so that my plugin file stays small and has one registry key.
31. As the package maintainer, I want one test suite that drives the public interface with a fake Thymer host, so that every rule is proven once.
32. As the package maintainer, I want a test that loads two separately bundled plugin copies into one window, so that the cross-plugin promises are proven the way users meet them.
33. As the package maintainer, I want the frozen contract to only gain fields from the first tag on, so that code of every version still finds every field it reads.
34. As the package maintainer, I want a readme that states the protocol rules, the domain terms and how to depend on the package, so that a new plugin author needs no other document.
35. As the owner, I want the repository free of tenant names, project names and private tracker IDs, so that publishing it exposes nothing private.

## Implementation Decisions

### Distribution

*   **Git dependency (decided 2026-12-18):** a dependency on the public GitHub repository `davdittrich/thymer-line-commands`, pinned by tag. No npm registry publish. The license is MIT, like the owner's other three Thymer plugins: `gh repo view` reported all three as public and MIT on 2026-12-18.
*   **Dependency line (proposed):** `"thymer-line-commands": "git+https://github.com/davdittrich/thymer-line-commands.git#v1.0.1"` in `devDependencies`, the only dependency field the Jira plugin's `package.json` uses; the module is a build-time input. The explicit HTTPS form keeps the lockfile on HTTPS, where the `github:` shorthand may resolve to SSH.
*   **The npm 12 Git gate (checked 2026-12-18):** npm 12 refuses every Git dependency by default (`allow-git` is `none`, error `EALLOWGIT`). Each consumer commits a project `.npmrc` holding `allow-git=root`, which allows the Git dependencies its own `package.json` names and no others. With it, the anonymous fetch proof below passed for `v1.0.0`.
*   **Install rules (proposed):** each consumer commits its lockfile and installs with `npm ci`, so the lockfile's commit sha wins over the tag. Tags never move after a push. A consumer moves its pin to a new tag with `npm uninstall thymer-line-commands && npm install --save-dev "git+https://github.com/davdittrich/thymer-line-commands.git#<tag>"`; without the uninstall, npm 12 stops with `EALLOWGIT`, because the old lockfile entry makes it treat the new commit as a non-root dependency. An unreleased change is tried with `npm install ../thymer-line-commands` in a consumer and never committed. It is tried with no other copy loaded in the window: it shares `VERSION` with the released copies, so with another copy loaded the load order picks the handler.
*   **Anonymous fetch proof (proposed):** the owner's machine holds SSH keys and credential helpers, so an ordinary first install proves nothing. In a scratch copy of the consumer, `GIT_SSH_COMMAND=false GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 npm ci --cache "$(mktemp -d)"` must succeed.
*   **Not a runtime plugin (decided 2026-12-18):** Thymer manifests have no dependency field and no load order (Alternatives Considered). The package is source that each plugin's esbuild bundle includes.
*   **Package entry point (proposed):** `package.json` sets `"type": "module"` and maps `exports` `"."` to `./linecommands.js` at the repository root. The bare import then resolves in both `tsc` and esbuild. No build step, no type declaration file and no runtime dependencies.
*   **Repository contents (proposed):** `linecommands.js`, its tests, `package.json`, a readme, an MIT license and a `.gitignore`. The readme holds the protocol rules, the line-command terms of the glossary and the install line. The author identity is the owner's GitHub no-reply address. Before the first push, a grep for tracker-ID patterns and tenant names prints nothing.
*   **Publishing gate (decided 2026-12-18):** before the first push, the file list is shown to the owner. The repository creation, the push and the tag happen only after the owner approves them.

### Module and interface

*   **Module changes (decided 2026-12-18):** the current module moves with its behaviour, plus these changes before the first tag. Proposed Architecture states each rule.
    1.  A shared handler behind frozen copy code replaces per-copy dispatch and the derived lister (Proposed Architecture: Copy code, Handler).
    2.  Each copy record holds its own SDK access, workspace, writer, hidden predicate and handler (Proposed Architecture: Shapes).
    3.  Each hidden predicate runs in its own `try`. A predicate that throws counts as "not hidden" for that check.
    4.  Each command points at the copy record of the plugin that registered it, and counts only while that record is live (Proposed Architecture: Liveness).
    5.  The module catches a rejecting or throwing `write` as a backstop.
    6.  The registry loses its `version` and `hidden` fields and each command's `version` and `plugin`. It gains `copies`, `handler`, `claimed` and `list`.
    7.  The interface narrows as listed below.
    8.  A created line of a type no key press makes runs nothing (Proposed Architecture: Handler, step 1). Today any created line counts.
    9.  A pick writes only while the line is unchanged since the list opened, through the picked command's writer, and passes the kept segments as `expected`.
    10. A claim stays in flight while its command runs.
*   **Privacy of the moved code (decided 2026-12-18):** tracker IDs and Jira-plugin wording leave the comments and test titles.
*   **Interface (decided 2026-12-18):** the module exports `createLineCommands(deps)` and `VERSION`.
    *   The `deps` are the SDK objects `events`, `ui` and `data`; `plugin`, the plugin guid; `workspace`, the workspace guid; the writer `write(lineGuid, text, expected)`; and the optional `isHidden(collectionGuid)`. There is no version option: a test that needs another version loads a rewritten copy of the module (Testing Decisions).
    *   `createLineCommands` joins the registry and returns `register({ name, description, run })`, `claimsLine(segments)` and `off()`. Their rules: Proposed Architecture: Handler.
    *   `register` returns `true` or `false`. A name held by a copy record that is no longer live is free again; a plugin that unloads without `off()` keeps its names until it, the window or the workspace reloads (Proposed Architecture: Liveness).
    *   `run(args, line)` should change its command line. A line left unchanged runs again on the next Enter after it, which a command may want for a retry: the Jira commands leave the line unchanged on bad arguments or a refused write (`plugin.js:315`, `:339-346`, `:353-354` and `:408-449`). The readme states this rule.
    *   `run` should return at once when its plugin has unloaded. The readme states this rule (Risks & Mitigations: a dead plugin's commands).
    *   `write` should resolve, and it should refuse when `expected` is given and the line's segments differ from it. A rejection or a throw is caught by the module, so the plugin's own catch is only for its status message. A pick writes `!name` with no trailing space through the picked command's writer, never through the passing copy's. The readme states these rules.
    *   A command's rejection is swallowed: the command reports its own errors.
    *   `off()` stops the listener and hands the departure to the handler (`leave`): this copy's commands and its open list go; another plugin's stay. `off()` may run again: it retries a listener removal that threw and changes nothing else.
    *   `parse`, `textOf`, `claims(text)` and the unregister function returned by `register` leave the interface.
*   **Jira writer fitness (checked 2026-12-18):** with each command pointing at its own copy, the Jira writer writes only picks of `!jira` and `!jira-jql`. It refuses only its own records, the lines below a description marker, its result region, a gone line or a line edited meanwhile (`src/store.js:535-545`, `:573-577`). It refuses everything while its store is not open (`plugin.js:179`), which now affects only its own picks. It compares against `expected` when given (Consumer change in the Jira plugin: Changes).

### Handler and claims

*   **Join and election (decided 2026-12-18, frozen):** as written under Proposed Architecture: Copy code. `copies` is keyed by plugin guid and holds at most one record per plugin.
*   **Ownership by record (proposed):** as written under Proposed Architecture: Shapes and Liveness.
*   **Frozen contract (decided 2026-12-18):** these parts are frozen at version 1 and may only gain fields: the copy code; the name grammar; the shapes of the copy record, the command, the handler and the writer; the meaning of each registry field. The handler treats every copy-record field added after version 1 as optional, because an older copy may pass the event. The module's handler methods take all state from their arguments and the registry, never from the copy that installed them.
*   **Claims (decided 2026-12-18):** the handler claims an Enter by `ev.lineItemGuid`. `claimed` maps each claimed guid to `Infinity` while its Enter is in flight, then to the `performance.now()` time the Enter ended. That clock is monotonic and shared by every plugin in the window, so a wall-clock jump never moves a claim. Each claim first walks the map oldest first: it skips in-flight entries, drops ended entries older than 10 s and stops at the first ended entry within 10 s. Entries end out of order, so the walk can keep an entry longer than 10 s, never shorter. An Enter that never ends, such as a read that never settles, keeps one entry. The guarantee: a claim lasts while its command runs and at least 10 s after it ends. The SDK passes an events API into each event's constructor (`types.d.ts:1937`, `:2020`). This suggests that each plugin gets its own event object, so the handler identifies an Enter by guid and not by object.
*   **Hidden predicates fail open (proposed):** a predicate that throws counts as "not hidden". A throwing predicate throws for every collection, so failing closed would stop every command in the window. The cost: on that plugin's hidden lines a command could run while its predicate is broken.
*   **Line types (proposed):** the list of types that run nothing is a handler rule, so a release can change it. No probe has recorded which type Thymer gives the line an Enter creates after a task, list or heading line; the rule therefore drops only types a key press cannot make.
*   **Registry upgrade (proposed):** a registry made by the current unreleased build, which a hot reload meets in the owner's window, upgrades in place through the per-field join. Its old fields stay unused, and its old commands have no copy record, so they are never live and any registration of their name replaces them. The old instance's listener ignores `claimed`, and Thymer may load the new instance before it unloads the old one. Only the Jira plugin bundles the unreleased module, and only in the owner's window, so the owner reloads the window once after the first package build loads. That removes the old listener and the old registry state; no other user meets this transition.
*   **Version rule (proposed):** `VERSION` goes up by one in every release that changes the module's code. A field whose meaning changes is a breaking change and needs a new registry key.
*   **Trust model (proposed):** the plugins in one window trust each other. A predicate that answers "hidden" for every collection is a bug of that plugin.
*   **Version at release (proposed):** `VERSION` is 1 and the first tag is `v1.0.0`. The protocol was never released (the owner, 2026-12-18; the Jira plugin's repository has no remote). The handler, the claims, the `copies` map, the copy record's `workspace` and the writer's `expected` therefore belong to version 1.
*   **Release v1.0.1:** `VERSION` is 2. The list snapshot is a JSON deep copy of the line's segments, because Thymer may edit the segments in place while the list is open. The registry key is unchanged.
*   **A line that moves (proposed):** the SDK gives a collection only on events (`types.d.ts:1943`, `:1952`); neither a line (`types.d.ts:2327-2670`) nor a record (`:3303-3829`) has a collection getter. A `record.moved` event exists (`types.d.ts:1870-1873`), but the copy record holds no `events`, so no handler can listen for it. The handler therefore rechecks the line's record, not its collection: a line moved into another record after the event or while the list is open runs nothing and takes no pick. A whole record moved into a hidden collection in that window keeps its guid and is not caught. Accepted by the owner on 2026-12-18 (Risks & Mitigations).
*   **Hidden lines during startup (checked 2026-12-18):** stored ticket bodies persist across reloads and can hold `!` lines, so a hidden line can hold command text before the Jira store opens (`openStore`, `src/store.js:180`). A stored line runs nothing by itself: a command runs only on a local `lineitem.created`, which needs the user's Enter. The Jira commands and writer refuse while the store is null (`plugin.js:179`, `:339` and `:408`). Peek, the plugin's route into a hidden record, needs the store (`plugin.js:251-252` and `:265`). What stays open: the user reaches a Jira hidden record another way during startup and presses Enter on a `!name` line of another plugin's command. The Jira predicate answers "not hidden" then (`plugin.js:147`), so that command runs. Accepted (Risks & Mitigations).

### Consumer change in the Jira plugin

*   **Type checking (proposed):** the package has no Thymer SDK types, so its own gate is its tests. Each consumer type-checks it by raising `maxNodeModuleJsDepth` from 0 to 1 in its `jsconfig.json`. A scratch test with TypeScript 7.0.2 on 2026-12-18 showed the effect. With 0, strict `tsc` fails the bare import (TS7016). With 1, it types the call and flags a wrong argument (TS2322). Depth 1 also makes `tsc` read the JavaScript of every untyped package. In the Jira plugin, `tsc` checks only `src`, `test`, `plugin.js` and the SDK types file (`jsconfig.json:14-19`). The one untyped dependency, `chrome-remote-interface`, is imported by no file in that set (`dev.js:7` imports it). At depth 1, `tsc` also reports errors inside the package's own JavaScript: a scratch test with TypeScript 7.0.2 on 2026-12-18 reported TS2339 from a package file. A package release therefore type-checks cleanly against the consumer's SDK types, which every consumer's `npm run check` proves. A symlinked development install (`npm install ../thymer-line-commands`) may resolve the module outside `node_modules` and bring it under the consumer's full strict check; that install is never committed. The readme states this check.
*   **Changes (proposed):**
    *   the plugin entry and the plugin tests import from the package, and the plugin passes `workspace: this.getWorkspaceGuid()` and its writer once in `createLineCommands`;
    *   the writer passes `expected` on to the store, and the store's `write` compares against `expected` when given, instead of its own fresh read (`src/store.js:573-577`);
    *   both `run` closures return at once when `this.unloaded` is set (`plugin.js:184-185`), and so does the writer, which answers `false` (`plugin.js:178-180`): `onUnload` keeps `this.store` (`plugin.js:202-210`);
    *   a `false` from `register` sets a neutral status, `Jira: !jira could not be registered`, because the name may be taken or the shared handler broken (`plugin.js:184-185`);
    *   `onUnload` will run each cleanup in its own `try`, `dropdown?.destroy()` (`plugin.js:206`) included, so one cleanup that throws no longer skips `off()` (`plugin.js:208`);
    *   the paste module's `PasteDeps.claims` becomes `claimsLine(segments)`, `runPaste` passes the segments and stops importing `textOf` (`src/paste.js:12`, `:56`, `:77-78`), and the plugin's wiring calls `lineCommands?.claimsLine(segments)`;
    *   `runPaste` asks `claimsLine` again on the fresh segments before it writes, so a command registered while Jira fetched keeps its line (`src/paste.js:104-108`);
    *   the local module and its test file go;
    *   the type-check config raises the depth;
    *   after the first package build loads, the owner reloads the window once (Handler and claims: Registry upgrade);
    *   the dependency and the lockfile are committed;
    *   the rebuilt bundle is committed;
    *   the design document follows the behaviour changes: any plugin's command runs through the shared handler; the handler, not the highest-version plugin, opens the list; a pick writes through the picked command's writer with `expected`; `claimsLine` replaces `claims(text)`; a dead plugin's commands stay until a reload replaces them;
    *   the design document's module count, diagram and module table rows point to the package (`docs/designs/jira.md:285-317` and the rows of `:327-346` that name the module);
    *   the paste module's row (`docs/designs/jira.md:327`) and the Paste step (`:494`) name `claimsLine` for `claims`;
    *   the design document's protocol section, its writer bullet included, points to the package (`docs/designs/jira.md:741-762`), and so does its wiring note (`:1565-1572`);
    *   the design document's build-plan rows that name the local module or its old functions point to the package (`docs/designs/jira.md:1170`, `:1184`, `:1738-1749` and `:1789-1794`);
    *   `GLOSSARY.md:3` says the plugin uses the shared package, not that it carries the protocol;
    *   the agent guide (`CLAUDE.md:77`) and the imports and comments that name the local module (`plugin.js:13`, `src/paste.js:12` and `:56`) name the package and its tag.
*   **Consumer tests (proposed):**
    *   the plugin tests import from the package (`test/plugin.test.js:13`);
    *   the shared plugin-test helper's `fire` sends the `recordGuid` of the env's line instead of always `"n1"` (`test/plugin.test.js:372`), so the test whose line sits in `"n2"` (`:850`) passes the record check;
    *   the hidden-collection test fires its positive control with a fresh `lineItemGuid`, because the claim of its first event would skip a second `"new"` (`test/plugin.test.js:721` and `:724`);
    *   the claims test (`test/plugin.test.js:776-782`) calls `claimsLine` with segments;
    *   the paste case whose `claims` stub throws on a line with a link (`test/paste.test.js:105-106`) changes: `claimsLine` is asked about every line, so its stub answers false; a seam 1 case proves that `claims` answers false for a line with a link;
    *   a new paste test holds the fetch until a command registers, then checks that the line keeps its text;
    *   a new plugin test makes an earlier cleanup throw and checks that `claimsLine` answers false after `onUnload`;
    *   a new plugin test runs `!jira` after `onUnload` and checks that no embed starts and the writer answers false;
    *   a new consumer test reads the committed `dist/plugin.js`, counts the occurrences of the text `Symbol.for("thymer.lineCommands")` and expects the count in the installed package source, so a second bundled copy doubles it.

## Testing Decisions

### What a good test is here

A test drives the public interface: `createLineCommands`, its three methods and `VERSION`. It observes what a user or a plugin sees: whether a command runs, the arguments it receives, the dropdowns opened, the line reads made and the text written through each writer. It asserts on source or bundle text only in two guards: the module imports nothing, and a consumer's bundle holds the registry key as often as one copy of the package does.

### Seam 1, the package interface with a fake Thymer host

A fake `events` (dispatching `lineitem.created`), `ui` (recording dropdowns) and `data` (serving and counting line reads) drive each copy. A test that needs a copy of another version imports a copy of the module written to a temporary directory with its `VERSION` line rewritten. Prior art: the current protocol tests (`test/linecommands.test.js`), which move with the module and change as follows:

*   the fake's `events.on` delivers only the plugin's own collection when the `collection` option is missing, as the SDK does for a collection plugin; today it stores the options and ignores them (`test/linecommands.test.js:31`);
*   fake lines carry a `record`, and `enter` sets `recordGuid` and `type` (`test/linecommands.test.js:15`, `:41`);
*   the fake gives each Enter one fresh `lineItemGuid`, shared by every host that hears that Enter; today it gives every Enter `"new"` (`test/linecommands.test.js:41`), which the claims would skip after the first Enter;
*   direct `fire` calls without `lineItemGuid` (`test/linecommands.test.js:76`, `:91`, `:100-103`) gain one;
*   the pick case awaits the write, which now follows a re-read (`test/linecommands.test.js:215-216`);
*   the parser cases (`test/linecommands.test.js:48-57`), which import the removed `parse` and `textOf`, run through `claimsLine` and through Enter;
*   the cases that pin per-copy dispatch (`test/linecommands.test.js:107-118`, `:131-132`) and the derived lister's tie (`:178-207`) become handler cases below;
*   the case that keeps a reloaded copy's command after the old copy's `off()` (`test/linecommands.test.js:129-135`) stays, now through `leave`;
*   the cases that expect `register` to return an unregister function (`test/linecommands.test.js:127` and `:130`) expect `true` or `false`, and the command goes with `off()`;
*   the cases that call `claims(text)` (`test/linecommands.test.js:165-166` and `:169-176`) call `claimsLine(segments)`;
*   the cases that assert `reg.version` (`test/linecommands.test.js:146` and `:149`) become "the higher version supplies the handler";
*   the cases that assert `reg.hidden` (`test/linecommands.test.js:259` and `:263`) become "`off()` removes the copy record and its predicate".

New cases:

*   two copies hear one Enter: the command runs once, with one line read;
*   the copy with the higher `version` supplies the handler; on a tie, the later join;
*   a copy that stops hearing events without `off()` blocks no other copy;
*   a plugin that reloads without `off()` keeps one copy record and runs a command once;
*   a reloaded plugin joins before the old instance's `off()`: the new commands, record and list stay;
*   `off()` of the copy whose handler is installed installs the next best handler; `off()` of the last copy leaves no handler;
*   after `off()`, `claimsLine` and `register` return false, also while another copy remains;
*   a handler that throws before its first `await` causes no unhandled rejection;
*   Enters whose events reach the copies interleaved each run once;
*   an ended claim older than 10 s is dropped, and a claim whose command is still running after 10 s stays, driven by a mocked `performance.now`;
*   an event without `lineItemGuid`, or without `afterGuid` and `parentGuid`, runs nothing;
*   a predicate that throws blocks nothing, and other predicates still apply;
*   a pick of another plugin's command goes through that plugin's writer with `expected`, whichever copy is the passing copy;
*   a refused pick leaves the line unchanged;
*   a `write` that rejects causes no unhandled rejection;
*   `claimsLine` answers through the installed handler's parser;
*   `register` returns `false` for a name outside the grammar;
*   `off()` closes the list only when its own copy opened it;
*   a registry of the old shape upgrades in place: its commands are never live, and registering one of their names succeeds;
*   a `leave` that throws still removes the copy record and installs the next best handler;
*   an `events.off` that throws still removes the copy's commands, record and handler, and a second `off()` retries the removal;
*   an `events.on` that throws leaves no registry key on a first join and no new field on an existing registry;
*   a plugin at a higher version reloads at a lower version without `off()`: the old handler, listener, commands and list go, and the old instance's `claimsLine` and `register` return false;
*   a `leave` that throws, at `off()` or at a reload, leaves no command of that copy running, listed, claimed or holding its name;
*   a copy replaced during its read: the Enter still runs once, through the handler installed when the read ends, in both orders of the reload and the read;
*   every copy leaves during a read: the Enter runs nothing and throws nothing;
*   a created `transclusion` line under a command line runs nothing; Enters that create `text`, `task` and `ulist` lines run the command;
*   a line moved into another record during the read runs nothing; a pick after the line moved writes nothing; a pick after the line changed is refused by a writer that honours `expected`;
*   a copy that departs while its read is pending opens the list through its plugin's current record, or no list without one;
*   a pick of a command whose plugin left after the list opened writes nothing; a writer that throws causes no unhandled error;
*   a lone `!` with no live command opens no list and keeps the open one;
*   a record of another workspace is never live: its command does not run, its name is free, and its handler is not elected;
*   `register` returns `false` for a `name` that is not a string, and the stored command holds no extra field;
*   a line of two plain-text segments that together read `!name args` runs through Enter and answers true in `claimsLine`; `!jira ` followed by a link does neither;
*   with no panel element, a lone `!` opens no list and the open list stays; a pick closes the list before it writes.

### Seam 2, two separately bundled copies in one window (owner request 2026-12-18)

The test builds two tiny fake plugins with esbuild, each bundling its own copy of the package. It sets each bundle's `globalName` itself and takes each bundle's export before it loads the next. One bundle's build rewrites `VERSION` to a higher value and adds a marker to each list label, both through an esbuild load transform, so a test sees which bundle's handler built a list. Both bundles run with `node:vm` in one context, so they share one `globalThis`, with one fake Thymer host. The test passes `performance` into the context. A fresh context per test needs no registry reset. Across real bundle boundaries it proves:

*   both plugins' commands run from one registry, and a name clash returns `false`;
*   a lone `!` opens exactly one list, holding both plugins' commands;
*   an Enter runs once, through the higher-version bundle's handler (its marker shows in the list), with one line read;
*   the same holds when the older bundle passes the Enter first;
*   a hidden predicate from one bundle stops a command of the other bundle on that collection;
*   after `off()` in the higher-version bundle, the other bundle's commands still run, and the list shows no marker: the remaining handler built it.

From the first tag on, a frozen bundle of each released tag joins the fixtures. Seam 2 then also loads real older code. The bundles of the current code are built into a temporary directory during the test and never committed. esbuild is a dev dependency of the package for this test; it never reaches a consumer's bundle.

### Consumer side, no new seam

The Jira plugin keeps its plugin tests, with the changes listed under Consumer change in the Jira plugin: Consumer tests. They prove it registers `!jira` and `!jira-jql`, passes its hidden-collection rule and stops its commands and writer after `onUnload`. Its gates stay `npm test` and `npm run check`. The implementation confirms that the bundle keeps no comment holding the registry key's text. A deliberately wrong-typed argument to `createLineCommands` makes `tsc` fail, then is reverted.

No test sees real delivery delay: the 10 s bound is tested against mocked time only.

### Story to proof

| Stories | Proof |
| --- | --- |
| 1, 4, 5, 18, 20 | Seam 1, moved command and pick cases |
| 2, 3 | Seam 1 list cases; seam 2, one list across bundles |
| 6, 10, 11 | Seam 1: a changed line, non-command texts and unknown names, through Enter and `claimsLine` |
| 7 | Seam 1: a non-local event runs nothing |
| 8, 9, 24, 25 | Seam 1 predicate cases; seam 2, a predicate across bundles |
| 12, 13, 33 | Seam 2, higher-version bundle and the frozen bundle of each released tag |
| 14 | Seam 1 and seam 2 read counts |
| 15, 16, 26 | Seam 1 cases for a silent copy, `off()`, reload order, the throwing handler and another workspace; consumer tests for `onUnload` and the unload guards |
| 17 | The Jira consumer change itself, with its `npm test` and `npm run check` |
| 19, 21 | Seam 1 `register` and `claimsLine` cases |
| 22, 23 | Seam 1 pick-writer and rejecting-`write` cases |
| 27 | Guard: the module imports nothing |
| 28 | The wrong-typed argument makes the consumer's `tsc` fail |
| 29 | The committed lockfile, `npm ci`, and the anonymous fetch proof |
| 30 | Consumer test: the bundle holds the registry key as often as one package copy |
| 31, 32 | The suites themselves |
| 34 | The owner's file-list review before the first push, which reads the readme for the protocol rules, the terms and the install line |
| 35 | The grep gate and the owner's file-list review |

## Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| A plugin unloads and its `onUnload` never reaches `off()`. | Its record, commands and predicate stay; if its handler is installed, it stays installed. Its predicate still answers for its own collections. | An unloaded plugin hears no events (`types.d.ts:959-960`), so its listener blocks nothing. Its handler is module code that takes its state from its arguments and the registry, so it still works. A reload of the plugin calls the old record's `off` and elects again, so its old listener, commands, list and handler go. After a workspace switch its record is no longer live, because its workspace differs. An equal or newer copy of another plugin that joins replaces the handler; otherwise a window reload clears it. The Jira plugin will run each cleanup in its own `try`, so `off()` is reached whenever Thymer calls `onUnload` (`types.d.ts:34-37`). |
| A dead plugin's commands still run. | The live handler runs that plugin's command against its torn-down state. A Jira command keeps its store and could still write (`plugin.js:202-210`, `:420-455`). | `run` returns at once when its plugin has unloaded; the Jira plugin checks `this.unloaded` in both commands and in its writer. The command's rejection is swallowed. |
| One Enter reaches each copy as a separate task. | A second copy could run the command again. | Claims, checked and recorded before the first `await`, kept while the command runs and at least 10 s after it ends. |
| A copy hears an Enter more than 10 s after the command it started ended. | It reads the command line again. | A command that changed its line no longer parses, so it does not run again. Only a command that left its line unchanged runs twice. The bound itself stays unverified. |
| A record moves whole into a hidden collection while its line is read or its list is open. | A command runs, or a pick writes, on a hidden line. | The SDK offers no collection getter for a line or a record, and the copy record holds no `events` for `record.moved`, so only a move to another record is caught. Plugins' hidden records are their own, so a user rarely moves a note into one. Accepted by the owner on 2026-12-18. |
| The user edits the line between the pick's re-read and the writer's write. | The edit could be overwritten. | The pick passes the segments the list kept as `expected`; a writer that honours it refuses. A writer that ignores `expected` keeps only its own compare-and-set. |
| A created line's type is not one the rule expects. | A command does not run, or runs after plugin code created a line. | The list of skipped types is a handler rule, so a release can change it; it skips only types a key press cannot make. |
| Old code handles an Enter. | Old rules run every command. | An equal or higher version replaces the handler, and every code release raises `VERSION`. |
| The newest handler is broken. | Every plugin's commands fail. `claimsLine` returns false, so a paste converter such as Jira's turns keys inside command lines into links (`src/paste.js:77-78`). | Removing its plugin calls `off()`, whose frozen code elects the next best handler even when `leave` or `events.off` throws; liveness keeps its commands from running either way. A fixed release replaces it. Jira's status says the command could not be registered, without blaming a name clash. |
| A newer handler gets an older copy's record. | A newer copy-record field is missing. | Every copy-record field added after version 1 is optional. |
| A hidden predicate throws. | Without a guard, every command in the window stops. | Each predicate runs in its own `try` and fails open (Handler and claims: Hidden predicates fail open). |
| A hidden predicate is too broad. | It blocks every plugin's commands. | Trust model: a bug of that plugin, fixed there. |
| A later version uses a new registry key. | Two registries in one window each run an Enter, so it runs twice. | A new key only for a breaking change, released to every plugin of the owner together. |
| A tag moves or the repository is compromised. | Foreign code runs in every plugin. | Lockfile commit sha with `npm ci`; tags never move; only the owner can push. |
| `write` rejects or throws. | An unhandled rejection in the window. | The module catches it. |
| The fetch fails at install. | The build fails. | The lockfile pins the commit; the anonymous fetch proof runs before the first consumer commit. |
| Private names reach the public repository. | A privacy leak. | The grep gate and the owner's file-list audit before the first push. |
| Depth 1 makes `tsc` read untyped package JavaScript. | Type errors from a dependency's code. | No file in the `tsc` set imports the one untyped dependency. Errors inside the package's own code do surface; a release type-checks against the consumer's SDK types first. |
| The user presses Enter on another plugin's `!name` line inside a Jira hidden record before the Jira store opens. | That command runs on a hidden line. | Peek needs the store, and a stored line runs nothing without the user's Enter. Accepted (Handler and claims: Hidden lines during startup). |

## Further Notes

*   A draft of the repository already exists on disk at `../thymer-line-commands` (one local commit, no remote). It was built before this spec, without approval. It lacks seam 2 and the module changes. It will be brought in line with the approved spec, or rebuilt.
*   Two runtime facts stay unprobed: which line type Thymer gives the line an Enter creates after a task, list or heading line, and whether `globalThis` survives a workspace switch. The line-type rule and the workspace field hold under either answer.
