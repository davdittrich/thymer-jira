# One shared line-command handler behind frozen copy code

Several plugins in one Thymer window each bundle their own copy of the line-command module, and Thymer gives plugins no dependency field and no load order. We keep one handler in the shared registry, supplied by the newest release. Each plugin keeps only frozen code: the join, the election of the handler, the departure, and three wrappers that each make one guarded call to that handler (its listener, `register` and `claimsLine`). The first copy to pass an Enter claims it by the new line's guid, so every Enter runs once, through the newest rules, with one line read. A fix in any released copy therefore reaches every plugin's commands, and an unloaded plugin's listener blocks nothing because it hears no events. A command counts only while its copy record is live, which is registry state, so no rule rests on a departure that completed.

## Considered Options

*   Each copy runs its own commands: an older copy keeps its older rules, and every Enter costs one read per copy.
*   A stored dispatcher handed over in `off()`: a plugin that unloads without `off()` takes the only listener with it.
*   An election of the newest copy at each Enter: a dead plugin's record can win, and then no copy acts.
*   An election among the copies that heard an Enter: Thymer promises no delivery order across plugins.
*   A shared handler with the rules in each listener: a newer copy cannot fix the rules an older listener holds.
*   A shared handler with registration and departure frozen in each copy: their ownership rules could never be fixed after version 1.
*   Correctness that rests on the handler's `leave`: a `leave` that threw left a departed plugin's commands running and their names reserved.
*   Handler replacement inside the handler's `leave`: a broken `leave` would keep its own handler installed for good.
*   Separate install rules at the join and in `off()`: a reload that rolled back a version kept the replaced record's handler installed for good. One election over the copy records of the caller's workspace, run by the join and by `off()`, replaces both.
*   A runtime shared plugin: every user installs a second plugin, Thymer gives no load order to count on it, and the shared code rests on one plugin's uptime.

## Consequences

These parts are frozen at version 1 and may only gain fields: the copy code (the join, the election, the departure and three guarded wrappers); the name grammar; the shapes of the copy record, the command and the handler; the meaning of each registry field. A breaking change needs a new registry key, and two registries in one window run each Enter twice.
