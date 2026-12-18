# Thymer Jira

A Thymer plugin that shows Jira Cloud issues inside Thymer notes, read-only. It uses the shared line-command package that the owner's Thymer plugins share, and does not carry the protocol itself.

## Language

### Line commands

**Line command**:
A note line whose whole text is `!name` or `!name args`, run when the user presses Enter at its end.
_Avoid_: slash command, bang command

**Command line**:
The note line that holds a line command or a lone `!`.
_Avoid_: input line, prompt

**Command**:
A name, a description and an action that one plugin registered under that name.
_Avoid_: entry, action, handler

**Command list**:
The one dropdown a lone `!` opens, holding every command of every plugin in the window.
_Avoid_: menu, picker, palette, lister

**Pick**:
The user's choice of a command in the command list, which writes `!name` into the command line.
_Avoid_: selection, completion

**Writer**:
A plugin's own way to write text into a line, which refuses the lines that plugin must not touch.
_Avoid_: setter, updater

**Copy**:
One plugin's bundled instance of the line-command module, running in a window.
_Avoid_: instance, client, consumer

**Registry**:
The one shared record per window that every copy joins: commands, copies, the handler, claims and the open command list.
_Avoid_: store, global state

**Handler**:
The shared code, supplied by the newest copy, that decides what every Enter does.
_Avoid_: dispatcher, owner, leader, elected copy

**Passing copy**:
The copy whose listener passes a given Enter to the handler first.
_Avoid_: claiming copy, winner

**Claim**:
The mark that one Enter has been handled, so that copies hearing it later skip it.
_Avoid_: lock, lease

**Copy record**:
A copy's entry in the registry, holding its SDK access, workspace, writer, hidden predicate and handler; it is the copy's identity.
_Avoid_: host, context, deps

**Live copy**:
A copy record that has not left, is still its plugin's record in the registry, and belongs to the asking copy's workspace. Only a live copy's commands run, appear in the command list or hold their names. Liveness is registry state: a plugin that unloads without leaving stays live until it or the window reloads.
_Avoid_: active copy, current copy

**Hidden predicate**:
A plugin's answer to whether a collection holds its hidden records, on whose lines no command runs and no command list opens.
_Avoid_: filter, guard
