// @ts-check
// The plugin entry: UI, lifecycle and event wiring — the SDK surface for those (thymer-jira-754).
// It owns the in-memory session, the siteMismatch guard, describe(err), the commands and the
// status bar; collection and record data access lives in src/store.js and all gateway traffic in
// src/jira.js. Nothing here calls fetch directly (settings.js goes through buildJira(), the jira
// client). The paste journey is src/paste.js, the conversion is the pure issue.linkify and a round
// is src/refresh.js; this file only decides when one runs.

import { DEFAULT_FIELDS, LEVELS, QUERY_LEVELS, levelFromWord, browseUrl, highestLevel, isIssueKey, linkTitle, makeTarget, normalizeSite, redact, resolveLevel, resultSegments, showsCard, stale } from "./src/issue.js";
import { CLEARED_MSG, identityChanged, readAuth, writeAuth, clearAuth, replaceAuth, sessionAuth } from "./src/device.js";
import { JiraError, connect, cooldownMs, isCancelled } from "./src/jira.js";
import { openSettings, plainSettings } from "./src/settings.js";
import { createLineCommands } from "thymer-line-commands";
import { NOT_FOUND_TTL_MS, runPaste, siteMismatchOf } from "./src/paste.js";
import { expiring, openStore, recordName } from "./src/store.js";
import { blockedBy, coolDown, refresh, upsertNow } from "./src/refresh.js";

/** The editor is idle for this long after the last keystroke before a paste converts. */
const PASTE_DEBOUNCE_MS = 1500;

const PANEL_ID = "jira-settings";

/** A message shows in full this long, then the status bar item shrinks to its icon: the full text stays in the tooltip, and the bar keeps its room for other plugins. */
const FLASH_MS = 8000;
/** The icon of a problem; a message that is no problem shows the ticket icon. It stays until the next message. */
const WARN_ICON = "alert-triangle";
/** The line command of each query form. @type {Record<Form, string>} */
const QUERY_COMMANDS = { list: "jira-jql", table: "jira-table" };

/** On globalThis, which a plugin reload keeps: the guid of the plugin whose save asks for a round, until its next instance takes it. */
const FILL = Symbol.for("davdittrich.jira.fill");

/** On globalThis too, one per plugin guid: the Save of the loaded instance. A Settings panel that stays open runs in an unloaded one, with its own store and queue of note writes (ikam). */
const saveKey = (/** @type {string} */ guid) => Symbol.for(`davdittrich.jira.save.${guid}`);

/** The targets of `from` whose query (note, jql, level, form) `to` does not hold unchanged. @param {Target[]} from @param {Target[]} to */
const changedQueries = (from, to) => from.filter((a) => !to.some((b) => a.note === b.note && a.jql === b.jql && a.level === b.level && a.form === b.form));

/** @typedef {"minimal" | "extended" | "complete"} Level */
/** The `id` is a random string made when the target is added, so a watermark survives harmless edits (design File 8). */
/** @typedef {"default" | Level} QueryLevel "default" is the config's level at the start of a round. */
/** @typedef {"list" | "table"} Form the shape of a query's results: one link line per ticket, or one native table (kvl7.25) */
/** `note` is the guid of the result note that holds the query's results. */
/** @typedef {{ id: string, jql: string, level: QueryLevel, note: string, form: Form }} Target */
/** @typedef {import("./src/issue.js").Field} Field */
/** @typedef {import("./src/issue.js").LevelFieldSets} LevelFieldSets */
/** @typedef {{ site: string, template: string, level: Level, targets: Target[], fields: LevelFieldSets }} Config */
/**
 * In-memory per-device state. Nothing here is shared between devices and nothing survives a reload.
 * @typedef {object} Session
 * @property {Map<string, any>} issueCache issues fetched this session: comment lists a retried round reuses, and the settings preview
 * @property {ReturnType<typeof expiring>} notFound bare-text tokens Jira answered 400/404 for; not re-queried for NOT_FOUND_TTL_MS (fxaj)
 * @property {any} lastIssue the newest issue rendered, for the settings template preview
 * @property {string | null} timeZone from me(); cleared when the token or site changes
 * @property {boolean} authHalt set on a 401: no more calls until a new token passes
 * @property {import("./src/device.js").Auth | null} [auth] the auth last used, see sessionAuth
 * @property {number} localCooldownUntil epoch ms; paste-triggered calls wait it out
 * @property {boolean} running a round is in flight
 */

/** Matches plugin.json custom, so a fresh install and this code never disagree. */
const DEFAULTS = /** @type {Config} */ ({ site: "", template: "%key% %summary% (%status%)", level: "minimal", targets: [], fields: DEFAULT_FIELDS });

/**
 * The field sets of a stored config: an entry stays when its id is a Jira field id, a later duplicate
 * across levels goes (first wins), a level that is no array takes its default, and minimal always starts
 * with summary. A name that is no text falls back to the id.
 * @param {any} raw @returns {LevelFieldSets}
 */
function readFields(raw) {
  const seen = new Set(["summary"]);
  const sets = /** @type {LevelFieldSets} */ ({ minimal: [], extended: [], complete: [] });
  for (const l of LEVELS) {
    const level = /** @type {Level} */ (l);
    const list = Array.isArray(raw?.[level]) ? raw[level] : DEFAULT_FIELDS[level];
    for (const f of list) {
      if (typeof f?.id !== "string" || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(f.id) || seen.has(f.id)) continue;
      seen.add(f.id);
      sets[level].push({ id: f.id, name: typeof f.name === "string" && f.name ? f.name : f.id });
    }
  }
  sets.minimal.unshift({ id: "summary", name: "Summary" });
  return sets;
}

/** @param {PluginConfiguration | null | undefined} conf @returns {Config} */
export function readConfig(conf) {
  const c = conf?.custom ?? {};
  return {
    site: typeof c.site === "string" ? c.site : DEFAULTS.site,
    template: typeof c.template === "string" && c.template ? c.template : DEFAULTS.template,
    level: /** @type {Level} */ (LEVELS.includes(c.level) ? c.level : DEFAULTS.level),
    fields: readFields(c.fields),
    targets: Array.isArray(c.targets) ? c.targets.filter((/** @type {any} */ t) => t && typeof t.jql === "string").map(makeTarget) : DEFAULTS.targets,
  };
}

/**
 * One status-bar line per error, with the action that fixes it, and the query it belongs to
 * when src/refresh.js set one.
 * @param {unknown} err @returns {string}
 */
export function describe(err) {
  const query = /** @type {any} */ (err)?.query;
  return query ? `${errorLine(err)} (${redact(query, readAuth()?.token)})` : errorLine(err);
}

/** An error line as the reason inside another line, which has the prefix already. @param {string} text */
const reason = (text) => text.replace(/^Jira: /, "");

/** The message is redacted again here: a non-JiraError may carry anything. @param {unknown} err @returns {string} */
function errorLine(err) {
  const raw = err && typeof err === "object" && "message" in err ? String(/** @type {any} */ (err).message) : String(err);
  const safe = redact(raw, readAuth()?.token);
  if (err instanceof JiraError) {
    switch (err.kind) {
      case "auth": return "Jira: token rejected — open Jira settings and enter a new token.";
      case "forbidden": return `Jira: the gateway refused this request (403) — check the token's permissions. ${safe}`;
      case "missing": return "Jira: not found (404) — the ticket or cloud ID may be wrong.";
      case "bad-request": return `Jira: the request was rejected (400) — check the JQL and the site. ${safe}`;
      case "rate": return "Jira: rate limit reached — pausing before the next request.";
      case "server": return `Jira: gateway error — it will be retried later. ${safe}`;
      case "network": return "Jira: no connection to the Jira gateway — check the network and try again.";
      case "invalid-reply": return `Jira: the gateway sent an unexpected reply — try again later. ${safe}`;
      case "cloud-id": return "Jira: cloud ID lookup failed — open Jira settings and select Test connection.";
    }
  }
  return `Jira: ${safe}`;
}

/**
 * A client that looked the cloud ID up stores it, so later rounds and pastes skip the lookup
 * (b36). Only over the auth the client was built from; identityChanged ignores an absent cloud
 * ID, so the running client is not cancelled. @param {import("./src/device.js").Auth} auth @param {{ cloudId: string }} jira
 */
function rememberCloudId(auth, jira) {
  if (auth.cloudId || !jira.cloudId || readAuth()?.cloudId) return; // a cloud ID stored meanwhile (a Test connection) stays: replaceAuth no longer sees it as a change (yz8)
  try { replaceAuth(auth, { ...auth, cloudId: jira.cloudId }); } catch { /* storage refused: the next round looks it up again */ }
}

export class Plugin extends AppPlugin {
  /** @type {Config} */ cfg = DEFAULTS;
  /** @type {Session} */ session = { issueCache: new Map(), notFound: expiring(NOT_FOUND_TTL_MS), lastIssue: null, timeZone: null, authHalt: false, auth: null, localCooldownUntil: 0, running: false };
  /** @type {Awaited<ReturnType<typeof openStore>> | null} */ store = null;
  /** One pending Paste per line guid, reset by every keystroke event. @type {Map<string, ReturnType<typeof setTimeout>>} */ pasteTimers = new Map();
  /**
   * The one request pace for the whole plugin: every client built here — refresh rounds and
   * pastes alike — receives it, so concurrent traffic stays one request at a time, MIN_GAP_MS
   * apart (thymer-jira-o8i / S15; the queue itself is owned by src/jira.js connect).
   * @type {import("./src/jira.js").Pace}
   */ pace = { at: -Infinity, tail: /** @type {Promise<unknown>} */ (Promise.resolve()) };
  /** @type {PluginStatusBarItem | null} */ bar = null;
  /** The one pending shrink of the bar's label; a newer message restarts it, onUnload clears it. @type {ReturnType<typeof setTimeout> | undefined} */ flashTimer;
  /** Set by onUnload, so a store that finishes opening after the unload removes its handlers at once instead of leaking them (thymer-jira-dcy). */
  unloaded = false;
  /** @type {Array<() => void>} */ cleanup = [];
  /** The line the user last edited on this device, for the Embed command (kvl7.14): set only by the local-event handler in onLoad. @type {{ line: string, record: string } | null} */ lastEdit = null;
  /** The open key list of the Embed command; PluginDropdown has only destroy(), so a new run and onUnload destroy it. @type {PluginDropdown | null} */ dropdown = null;
  /** This plugin's handle on the shared "!name args" line commands (kvl7.18); set by onLoad. @type {ReturnType<typeof createLineCommands> | null} */ lineCommands = null;

  /** True while a config save runs: a round must not write a note that it clears (4wvc), and a second save would overwrite it (ub82). */
  saving = false;

  onLoad() {
    const g = /** @type {any} */ (globalThis);
    const key = saveKey(this.getGuid());
    const save = (/** @type {Config} */ next) => this.saveSettings(next); // a function only: no session or token goes on window
    g[key] = save;
    this.cleanup.push(() => { if (g[key] === save) delete g[key]; });
    this.cfg = readConfig(this.getConfiguration());
    const auth = readAuth();
    const mismatch = this.siteMismatch(); // only the load-time cloudId clear below reads it; every gate recomputes live (thymer-jira-60w)
    if (mismatch && auth) try { writeAuth({ site: auth.site, token: auth.token }); } catch { /* storage refused: the gate still sees the mismatch, and the plugin must load (frm) */ } // the stale cloudId is cleared; the token stays until settings says otherwise

    this.bar = this.ui.addStatusBarItem({ label: "", icon: "ticket", tooltip: "Jira", onClick: () => this.dispatch(this.openSettings()) });
    this.cleanup.push(() => this.bar?.remove());
    this.cleanup.push(() => clearTimeout(this.flashTimer));
    const idle = this.initialStatus();
    this.setStatus(idle.text, idle.ok ? "ok" : "problem"); // icon, tooltip and flash apply from load
    this.ui.registerCustomPanelType(PANEL_ID, (panel) => { this.dispatch(openSettings(this.owner(), panel, this.session)); });

    this.dispatch(this.initStore());
    // The plugin's own lines (hidden collections, meta-only writes) never arm a paste timer (22s.11).
    // A created event carries no segments (SDK), so only updates filter on them.
    // The plugin's result lines and tables arrive as local events too; none is a paste or the user's last edit (kvl7.25).
    /** The one rule of the plugin's hidden collections, for the two listeners below and the line commands. The store is null before initStore settles. @param {string | null} g */
    const hiddenCol = (g) => Boolean(this.store?.lines.isHidden(g));
    /** The one filter of both uses below: a local event of a line outside the plugin's hidden collections. @param {PluginEventLineItem} ev */
    const isUserLine = (ev) => Boolean(ev.source.isLocal && ev.lineItemGuid && !hiddenCol(ev.collectionGuid));
    /** @param {PluginEventLineItem} ev */
    const onPaste = (ev) => {
      if (isUserLine(ev)) this.armPaste(/** @type {string} */ (ev.lineItemGuid));
    };
    // The Embed command's last-edit entry (kvl7.14): a text line created or a line whose segments changed. The transclusion child embeds.ensure creates is a local created event too, and must not replace it.
    /** @param {PluginEventLineItem} ev */
    const track = (ev) => {
      if (isUserLine(ev) && ev.recordGuid) this.lastEdit = { line: /** @type {string} */ (ev.lineItemGuid), record: ev.recordGuid };
    };
    const idCreated = this.events.on("lineitem.created", (ev) => { if (this.store?.lines.isOwnWrite(ev)) return; onPaste(ev); if (ev.type === "text") track(ev); }, { collection: "*" });
    const idUpdated = this.events.on("lineitem.updated", (ev) => { if (ev.hasSegments() && !this.store?.lines.isSelfWrite(/** @type {string} */ (ev.lineItemGuid), ev.getSegments() ?? [])) { onPaste(ev); track(ev); } }, { collection: "*" });
    const onPage = () => this.dispatch(this.checkPage()); // panel events carry no data the check needs
    const idNav = this.events.on("panel.navigated", onPage);
    const idFocus = this.events.on("panel.focused", onPage);
    this.cleanup.push(() => {
      this.events.off(idCreated);
      this.events.off(idUpdated);
      this.events.off(idNav);
      this.events.off(idFocus);
    });

    // The line command !jira KEY [LEVEL] (kvl7.18). The module writes no line itself: its write is the store's eligibility-checked line writer.
    const lineCommands = createLineCommands({
      events: this.events,
      ui: this.ui,
      data: this.data,
      plugin: this.getGuid(),
      workspace: this.getWorkspaceGuid(), // copies of one window's workspace share one handler; another workspace never joins it
      isHidden: hiddenCol,
      // The store's eligibility-checked write, with the caller's read of the line as `expected`: a copy outlives the plugin until off() runs, so it writes nothing after unload and never rejects.
      write: async (/** @type {string} */ lineGuid, /** @type {string} */ text, /** @type {PluginLineItemSegment[] | undefined} */ expected) => {
        if (this.unloaded) return false;
        try { return (await this.store?.lines.write(lineGuid, text, expected)) ?? false; } catch (e) { this.setStatus(describe(e)); return false; }
      },
    });
    this.lineCommands = lineCommands;
    this.cleanup.push(() => lineCommands.off());
    // A run or a write that a held list or a pending call delivers after unload must do nothing: the registry copy outlives the plugin until off() runs.
    // The status names no cause: a failed register has more than one (another plugin's name, a broken shared handler).
    /** @type {Array<[string, string, (args: string, line: PluginLineItem) => Promise<unknown>]>} */
    const typed = [
      ["jira", "embed a Jira ticket", (args, line) => this.jiraCommand(args, line)],
      [QUERY_COMMANDS.list, "list the tickets of a JQL query in this note", (args, line) => this.jqlCommand(args, line, "list")],
      [QUERY_COMMANDS.table, "show the tickets of a JQL query in this note as a table", (args, line) => this.jqlCommand(args, line, "table")],
    ];
    for (const [name, description, fn] of typed) {
      if (!lineCommands.register({ name, description, run: (args, line) => (this.unloaded ? undefined : this.dispatch(fn(args, line))) })) this.setStatus(`Jira: !${name} could not be registered`);
    }

    /** @type {Array<[string, string, () => void]>} */
    const commands = [
      ["Jira: Refresh now", "refresh", () => this.dispatch(this.runRefresh(true))], // manual skips only the 10-minute age check
      ["Jira: Add a query…", "search", () => this.dispatch(this.openSettings())], // settings is where queries are added; the first import runs with the refresh cycle
      ["Jira: Settings", "settings", () => this.dispatch(this.openSettings())],
      ["Jira: Peek ticket", "eye", () => this.dispatch(this.peekTicket())],
      ["Jira: Embed ticket…", "layout-cards", () => this.dispatch(this.openEmbedDropdown())],
      ["Jira: Clear token", "trash", () => { clearAuth(); this.setStatus(CLEARED_MSG, "ok"); }],
    ];
    for (const [label, icon, fn] of commands) {
      const cmd = this.ui.addCommandPaletteCommand({ label, icon, onSelected: fn });
      this.cleanup.push(() => cmd.remove());
    }
  }

  onUnload() {
    this.unloaded = true;
    for (const pending of this.pasteTimers.values()) clearTimeout(pending);
    this.pasteTimers.clear();
    // Each step runs alone: one that throws must not skip the rest, off() above all, or a dead plugin keeps its handlers.
    const attempt = (/** @type {() => void} */ step) => { try { step(); } catch { /* nothing can report an error from an unload */ } };
    attempt(() => this.closeDropdown());
    for (const undo of this.cleanup.splice(0)) attempt(undo);
    this.bar = null;
  }

  /**
   * True when the stored token was saved for a different site than this device's config. Computed
   * live from readAuth() and cfg.site at every gate, never cached on the instance: a fixing Test
   * connection or Clear token opens the gate again without a reload (thymer-jira-60w / S6).
   */
  siteMismatch() { return siteMismatchOf(readAuth(), this.cfg.site); }

  /** @returns {{ text: string, ok: boolean }} the idle line before any refresh ran; only "ready" is no problem */
  initialStatus() {
    if (this.siteMismatch()) return { text: "Jira: the stored token belongs to a different site — open settings.", ok: false };
    if (!readAuth()?.token) return { text: "Jira: needs token — open settings.", ok: false };
    return normalizeSite(this.cfg.site) ? { text: "Jira: ready", ok: true } : { text: "Jira: no site is saved — open Jira settings and select Save.", ok: false };
  }

  /**
   * The one writer of the status bar item. The message shows in full for FLASH_MS, then only the icon
   * stays; the full redacted text is the tooltip. The caller names the tone — the text is never parsed.
   * "keep" shows the label only: a standing warning keeps its icon and its reason.
   * @param {string} text @param {import("./src/device.js").StatusTone} [tone]
   */
  setStatus(text, tone = "problem") {
    const bar = this.bar;
    if (!bar) return;
    const safe = redact(text, readAuth()?.token);
    if (tone !== "keep") {
      bar.setTooltip(safe);
      bar.setIcon(tone === "ok" ? "ticket" : WARN_ICON);
    }
    bar.setLabel(safe);
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => { if (!this.unloaded) this.bar?.setLabel(""); }, FLASH_MS);
  }

  /** One owner for every fire-and-forget dispatch: a rejection becomes a status line, never an unhandled promise (thymer-jira-nai). @param {Promise<unknown>} p */
  dispatch(p) { return p.catch((e) => this.setStatus(describe(e))); }

  /** The note open when settings was asked for; read before createPanel, whose new panel has only itself as active record. @type {string | null} */ settingsNote = null;

  async openSettings() {
    this.settingsNote = this.ui.getActivePanel()?.getActiveRecord()?.guid ?? null;
    const panel = (await this.ui.createPanel()) ?? this.ui.getActivePanel();
    panel?.navigateToCustomType(PANEL_ID);
  }

  /**
   * The one owner of "which ticket does the open note show" for the ticket commands (kvl7.15, kvl7.14).
   * The keys are the link index's for the active note, plus the result region's when withRegion.
   * Exactly one distinct key gives { key, page }; anything else gives { status } for the bar.
   * @param {{ withRegion: boolean }} opts
   * @returns {Promise<{ key: string, page: string } | { status: string }>}
   */
  async keyOfActiveNote({ withRegion }) {
    const page = this.ui.getActivePanel()?.getActiveRecord()?.guid;
    if (!page) return { status: "Jira: no note is open." };
    const store = this.store;
    if (!store) return { status: "Jira: not ready yet — try again in a moment." };
    const keys = new Set(store.lines.index().filter((e) => e.page === page).map((e) => e.key));
    if (withRegion) {
      const held = await store.results.read(page);
      if (!held.gone) for (const k of held.keys) keys.add(k);
    }
    if (keys.size === 0) return { status: "Jira: no ticket on this note." };
    if (keys.size > 1) return { status: "Jira: this note shows several tickets — open one from its embed or link." };
    return { key: [...keys][0], page };
  }

  /** Opens the one ticket's hidden record in a split panel beside the note; the note's own panel stays on the note. */
  async peekTicket() {
    const r = await this.keyOfActiveNote({ withRegion: true });
    if ("status" in r) return this.setStatus(r.status);
    const guid = this.store?.tickets.guidOf(r.key);
    if (!guid) return this.setStatus(`Jira: no ticket record yet for ${r.key}`);
    const panel = await this.ui.createPanel({ afterPanel: this.ui.getActivePanel() ?? undefined });
    if (!panel) return this.setStatus("Jira: could not open a panel.");
    panel.navigateTo({ type: "edit_panel", rootId: guid, subId: null, workspaceGuid: this.getWorkspaceGuid() });
  }

  /**
   * The command Jira: Embed ticket… (kvl7.14): a list of the known keys at the line the user last
   * edited in the active note. A key not stored yet goes in through the line command !jira KEY,
   * because the SDK gives a dropdown no read of its search text.
   */
  async openEmbedDropdown() {
    const store = this.store;
    if (!store) return this.setStatus("Jira: not ready yet — try again in a moment.");
    const note = this.ui.getActivePanel()?.getActiveRecord()?.guid;
    const edit = this.lastEdit;
    const segs = edit && note && edit.record === note ? await store.lines.readSegments(edit.line) : null; // a null read: the line is gone or not a text line
    if (!edit || !segs) return this.setStatus("Jira: type in the note first, then run Embed ticket again.", "keep");
    const anchor = this.ui.getActivePanel()?.getElement();
    if (!anchor) return this.setStatus("Jira: no open note to attach the ticket list to.", "keep");
    // seen is a deep copy: the host may edit the line's segments in place.
    /** @type {{ fill: string, seen: any[] } | { after: string }} */
    const place = segs.every((s) => s.type === "text" && !String(s.text ?? "").trim()) ? { fill: edit.line, seen: JSON.parse(JSON.stringify(segs)) } : { after: edit.line };

    const here = await this.keyOfActiveNote({ withRegion: false });
    /** @type {string[]} */ const keys = "key" in here ? [here.key] : [];
    for (const r of await store.tickets.rows()) if (!keys.includes(r.key)) keys.push(r.key);
    if (!keys.length) return this.setStatus("Jira: no ticket is known yet — paste a Jira link or key into a note first.", "keep");
    const options = keys.map((key) => {
      const name = recordName(this.data, store.tickets.guidOf(key) ?? "");
      return { label: name && name !== key ? `${key} ${name}` : key, onSelected: () => { this.closeDropdown(); this.dispatch(this.embedTicket(key, place)); } };
    });
    this.closeDropdown(); // no await between this and createDropdown: two runs never leave two lists open
    this.dropdown = this.ui.createDropdown({ attachedTo: anchor, options });
  }

  closeDropdown() {
    this.dropdown?.destroy();
    this.dropdown = null;
  }

  /**
   * The line command !jira KEY [minimal|extended|complete] (kvl7.18): KEY alone embeds at the default
   * level, KEY and a level (or any prefix of it, such as e) pin that level. Any other shape gives one
   * status line and no write; the embed itself is embedTicket, which owns every gate.
   * @param {string} args @param {PluginLineItem} line
   */
  async jiraCommand(args, line) {
    const [typed, level, ...extra] = args.split(/\s+/).filter(Boolean);
    const key = typed?.toUpperCase(); // a key in small letters is still a key
    const full = levelFromWord(level);
    if (!isIssueKey(key) || extra.length || (level !== undefined && !full)) return this.setStatus("Jira: use !jira KEY [minimal|extended|complete] (or m, e, c)", "keep");
    const seen = JSON.parse(JSON.stringify(line.segments)); // before any await: text typed from here on stays
    return this.embedTicket(key, { fill: line.guid, seen }, /** @type {Level | undefined} */ (full));
  }

  /**
   * The argument parser of the query line commands !jira-jql and !jira-table (kvl7.24): a first word
   * that is a query level or a prefix of one (e, c, m, d) is the level, the rest is the JQL; a
   * trailing word is always JQL. Null when no JQL remains.
   * @param {string} args @returns {{ level: QueryLevel, jql: string } | null}
   */
  parseQueryArgs(args) {
    const text = args.trim();
    const first = text.split(/\s+/, 1)[0];
    const level = levelFromWord(first, QUERY_LEVELS);
    const jql = level ? text.slice(first.length).trim() : text;
    return jql ? { level: /** @type {QueryLevel} */ (level ?? "default"), jql } : null;
  }

  /**
   * The line commands !jira-jql (form "list") and !jira-table (form "table") [level] <JQL> (kvl7.24, kvl7.25): the
   * line becomes one code segment, so it never fires again and Paste never converts it, and the note's query becomes its target.
   * @param {string} args @param {PluginLineItem} line @param {Form} [form]
   */
  async jqlCommand(args, line, form = "list") {
    const name = QUERY_COMMANDS[form];
    const seen = JSON.parse(JSON.stringify(line.segments)); // before any await: text typed from here on stays
    const store = this.store;
    if (!store) return this.setStatus("Jira: not ready yet — try again in a moment.");
    const note = line.record?.guid;
    if (!note || !(await store.lines.eligibleForPaste(line.guid))) return this.setStatus("Jira: this line belongs to the plugin; type in a line of your own.", "keep");
    const query = this.parseQueryArgs(args);
    if (!query) return this.setStatus(`Jira: use !${name} [level] <JQL>`, "keep");
    const code = `${name} ${args}`;
    if (!(await store.lines.replaceSegments(line.guid, [{ type: "code", text: code }], seen))) return this.setStatus("Jira: the line changed meanwhile; run the command again.");
    let saved = false;
    try {
      saved = await this.setNoteQuery(note, { ...query, form });
    } finally {
      if (!saved) {
        // A failed save gives the typed command back (it runs again only on the next Enter), compared by type and text because the host may reshape the segment; a user edit stays (kvl7.38).
        const now = await store.lines.readSegments(line.guid).catch(() => null);
        if (now?.length === 1 && now[0]?.type === "code" && now[0]?.text === code) await store.lines.replaceSegments(line.guid, seen, now).catch(() => false);
      }
    }
  }

  /**
   * The one writer of note-line queries (kvl7.24): the note's target takes the query (its id stays), or a
   * new target is added; one query per note. The config save reloads every device: this one's new instance runs a round at once, the others from checkPage.
   * @param {string} note @param {{ jql: string, level: QueryLevel, form: Form }} query @returns {Promise<boolean>}
   */
  async setNoteQuery(note, { jql, level, form }) {
    const cfg = readConfig(this.liveConf()); // this.cfg can hold values that a save just replaced (ub82)
    const { targets } = cfg;
    const at = targets.findIndex((t) => t.note === note);
    if (at >= 0) targets[at] = { ...targets[at], jql, level, form };
    else targets.push({ id: crypto.randomUUID(), jql, level, note, form });
    if (!(await this.saveSettings({ ...cfg, targets }))) {
      this.setStatus("Jira: the query could not be saved.");
      return false;
    }
    return true;
  }

  /**
   * The one owner of "a note's results go with its query" (kvl7.24, F24-1), run by saveSettings before the save for
   * Settings Save and setNoteQuery alike: every note of `prev` whose query (jql, level, form) is not among `next`
   * unchanged — removed, replaced or re-noted — gets its result region emptied. After the save no round writes
   * a removed or left note again, so nothing else would. A store that is not open refuses the save.
   * @param {Target[]} prev @param {Target[]} next
   */
  async clearDroppedRegions(prev, next) {
    const notes = new Set(changedQueries(prev, next).filter((t) => t.note).map((t) => t.note));
    if (!notes.size) return;
    if (!this.store) await this.initStore();
    const store = this.store;
    if (!store) throw new Error("the result notes could not be cleared: the plugin store is not open");
    for (const note of notes) await store.results.write(note, []);
  }

  /** The config that is stored now. A fresh handle, since an instance keeps the config of its load: a save reloads the plugin, but a Settings panel or a command of the old instance can still save (live probe, ub82). */
  liveConf() {
    return this.data.getPluginByGuid(this.getGuid())?.getConfiguration() ?? this.getConfiguration();
  }

  /**
   * The one owner of "write this ticket's link line and live embed here", for the palette command
   * and the line command !jira KEY (kvl7.18). `place` is the line to fill, with the segments it was
   * chosen on (`seen`), or the line to write below. `level` is one of LEVELS or undefined (the default level, no pin).
   * @param {string} key @param {{ fill: string, seen: any[] } | { after: string }} place @param {Level} [level]
   */
  async embedTicket(key, place, level) {
    const store = this.store;
    if (!store) return this.setStatus("Jira: not ready yet — try again in a moment.");
    // `level` is the pin, set only when the user asked for one; levelUsed is the pin or the default and decides the fetch and the card.
    const levelUsed = level ?? resolveLevel({ level: "default" }, this.cfg);
    // Step 1: every gate before any write, also when the record exists.
    if (!isIssueKey(key)) return this.setStatus(`Jira: ${key} is not an issue key.`, "keep");
    const site = normalizeSite(this.cfg.site);
    if (!site) return this.setStatus("Jira: set the Jira site in settings first."); // linkify's twin: an empty site writes https:///browse/KEY
    const at = "fill" in place ? place.fill : place.after;
    if (!(await store.lines.eligibleForPaste(at))) return this.setStatus("Jira: this line belongs to the plugin; type in a line of your own.", "keep");

    /** @type {{ lineGuid: string, handle: any, guid: string } | null} */ let made = null;
    let held = false;
    try {
      // Step 2: the record. session.running stays true through the pin write of step 3 (F21-2): a round in between would compute level(key) without the pin.
      let guid = store.tickets.guidOf(key);
      const row = guid ? (await store.tickets.rows()).find((r) => r.key === key) : undefined;
      // The stored record and a cached issue can carry the line when no fetch is possible or it fails (v1ja).
      const auth = sessionAuth(this.session); // before the cache read: a new identity empties it
      let issue = this.session.issueCache.get(key); // held: Paste can evict the entry during the awaits below
      const usable = Boolean(guid && issue?.fields && !(level && stale(row, level, this.cfg.fields)));
      /** Why no fetch answered, as the arguments of setStatus. @type {[string, import("./src/device.js").StatusTone?] | null} */ let problem = null;
      let halted = false;
      const blocked = this.blocked(null, auth);
      if (blocked === "running") problem = ["Jira: busy with another request — run the command again in a moment.", "keep"];
      else if (blocked || !auth) problem = [this.blockedLine(blocked ?? "no-token")];
      else {
        this.session.running = true;
        held = true;
        const stillCurrent = () => readAuth()?.token === auth.token;
        try {
          this.setStatus(`Jira: fetching ${key}…`, "keep");
          const jira = await this.owner().buildJira({ site: auth.site, token: auth.token, cloudId: auth.cloudId, cancelled: this.cancelSignal(auth) });
          rememberCloudId(auth, jira);
          const res = /** @type {any} */ (await upsertNow({ jira, store, config: this.cfg, session: this.session, now: Date.now }, [key], highestLevel([levelUsed, row?.level]))); // never below the stored level: that would drop its body parts
          if (!(res.fetched instanceof Map)) { // a round-ending failure: its outcome carries the errors
            const last = res.errors?.length ? res.errors[res.errors.length - 1] : null;
            halted = res.halted === "auth";
            if (halted && stillCurrent()) this.session.authHalt = true;
            if (isCancelled(last)) return;
            problem = [last ? describe(last) : `Jira: could not fetch ${key}.`];
          } else {
            issue = res.fetched.get(key) ?? issue;
            const last = res.errors.at(-1);
            if (!res.fetched.has(key)) {
              // Jira answers an unknown key with a 400, a 404 or no issue.
              const unknown = !last || (last instanceof JiraError && (last.kind === "bad-request" || last.kind === "missing"));
              // A key that nothing is stored for is likely a typing error, which leaves no standing warning.
              problem = unknown ? [`Jira: ${key} was not found — check the key and that your token may see it.`, guid ? undefined : "keep"] : [describe(last)];
            } else if (res.failed.has(key)) problem = [`Jira: ${key} could not be stored.${last ? ` ${reason(describe(last))}` : ""}`];
          }
        } catch (e) {
          problem = [describe(e)];
        }
      }
      if (problem && (halted || !usable)) return this.setStatus(...problem);
      guid = store.tickets.guidOf(key);
      if (!guid) return this.setStatus(`Jira: no ticket record yet for ${key}`);
      // Step 3: the link line, then its index entry (the pin when a level was asked for).
      const title = linkTitle(issue, this.cfg.template);
      const segments = resultSegments({ title, url: browseUrl(site, key) });
      /** @type {any} */ let handle = null;
      let lineGuid = at;
      if ("fill" in place) {
        if (!(await store.lines.replaceSegments(place.fill, segments, place.seen))) return this.setStatus("Jira: the line changed meanwhile; run the command again.");
      } else {
        handle = await store.lines.insertAfter(place.after, segments);
        if (!handle) return this.setStatus("Jira: the link line could not be written.");
        lineGuid = handle.guid;
      }
      if (!(await store.lines.add(lineGuid, key, title, level))) return this.setStatus("Jira: the link was written but will not update — delete the line and try again.");
      this.setStatus(problem ? `Jira: ${key} embedded from stored data — ${reason(problem[0])}` : `Jira: ${key} embedded.`, "keep"); // before the embed steps: their own message wins
      made = { lineGuid, handle, guid };
    } finally {
      if (held) this.session.running = false;
    }
    // Steps 4 and 5: minimal shows the link line only, so no card and no "embeds are off" notice. A filled line may already hold a card; a new line has no children, so only a fill needs the removal.
    if (showsCard(levelUsed)) {
      if (store.embeds.ok()) await store.embeds.ensure(made.lineGuid, made.guid, undefined, made.handle ?? undefined);
      else this.setStatus("Jira: embeds are off on this device; link written.");
    } else if ("fill" in place) await store.embeds.ensure(made.lineGuid, null);
    const note = this.ui.getActivePanel()?.getActiveRecord()?.guid ?? this.lastEdit?.record;
    if (note) this.lastEdit = { line: made.lineGuid, record: note };
  }

  /** @type {Promise<void> | null} */ opening = null;

  /** Opens the store one call at a time: a Refresh now during the load's open waits for it instead of opening a second (e2d). */
  initStore() {
    return (this.opening ??= this.openOnce().finally(() => { this.opening = null; }));
  }

  /** Opens the store; its listeners keep the link index current. Failures surface on the status bar. */
  async openOnce() {
    try {
      const store = await openStore(this.data, this.events, { getSite: () => normalizeSite(this.cfg.site), onError: (e) => this.setStatus(describe(e)) });
      if (this.unloaded) { store.off(); return; } // the plugin went away while the store opened: no handler may survive it (thymer-jira-dcy / S16)
      this.store = store;
      this.cleanup.push(store.off); // off() removes every events.on id openStore kept (group A, src/store.js)
      // The device whose save asked for a round runs it at once, whatever the age of the last round; while a save runs, the mark stays for the next instance.
      const g = /** @type {any} */ (globalThis);
      const fill = !this.saving && FILL in g && g[FILL] === this.getGuid();
      if (fill) delete g[FILL];
      this.dispatch(fill ? this.runRefresh(true) : this.checkPage()); // design "Refresh cycle": the active page is checked on load too
    } catch (e) {
      this.setStatus(describe(e));
    }
  }

  /**
   * G5 item 1: a round starts only while Jira data is on screen — the link index lists the
   * active record, or the active record is a target's result note. Any other page sends nothing.
   */
  async checkPage() {
    const store = this.store;
    if (!store) return;
    const rec = this.ui.getActivePanel()?.getActiveRecord();
    const holdsJiraData = Boolean(rec && (store.lines.index().some((e) => e.page === rec.guid) || this.cfg.targets.some((t) => t.note && t.note === rec.guid)));
    if (!holdsJiraData) return;
    await this.runRefresh(false);
  }

  /**
   * One round over the whole workspace (G5 item 2), guarded by `session.running`. Manual runs
   * skip only the age check; every other gate still applies.
   * @param {boolean} manual
   */
  async runRefresh(manual) {
    if (!this.store && manual) await this.initStore(); // a store that failed at load gets another try (e2d); a failure is already on the bar
    const store = this.store;
    if (!store) return;
    const auth = sessionAuth(this.session);
    // Manual runs pass round null to skip only the age.
    const round = manual ? null : await store.state.getRound();
    const blocked = this.blocked(round, auth);
    if (blocked) {
      if (manual) this.setStatus(this.blockedLine(blocked), blocked === "running" ? "keep" : "problem"); // nothing failed while a round runs: the icon stays; a refresh the user asked for never ends in silence (e2d)
      return;
    }
    if (!auth) return; // blockedBy() already rejected the no-token case; this narrows the type
    // A round must not start during a config save: it would write a note that the save clears (4wvc). Nothing awaits between this check and the start.
    if (this.saving) {
      if (manual) this.setStatus("Jira: a settings change is being saved; try again in a moment", "keep"); // a refresh the user asked for never ends in silence (e2d)
      return;
    }

    this.session.running = true;
    // Clear token or unload cancels this round's client before its next request, so the old and
    // new instances can never write at once (F-d359c20615 / F-ffcc3f16a2).
    const stillCurrent = () => readAuth()?.token === auth.token; // the verdict of a stale token must not move the session (F-21579abc7f)
    // A config save stops the round too: it holds the old queries and would write a note that the save clears (4wvc). Paste and Embed write no result region, so they go on.
    const cfg = this.cfg;
    const cancelled = this.cancelSignal(auth);
    try {
      this.setStatus("Jira: refreshing…", "keep"); // a long round shows it is running (e2d); only the outcome says whether Jira is healthy
      const jira = await this.owner().buildJira({ site: auth.site, token: auth.token, cloudId: auth.cloudId, cancelled: () => cancelled() || this.saving || this.cfg !== cfg });
      rememberCloudId(auth, jira);
      const reconciled = await store.state.getReconciled();
      const nowMs = Date.now();
      const res = await refresh({ jira, store, config: this.cfg, session: this.session, now: Date.now, reconcile: Boolean(reconciled && nowMs - reconciled >= 86_400_000) });
      if (res.halted === "auth" && stillCurrent()) this.session.authHalt = true; // no more calls until a new token passes
      const last = res.errors?.filter((e) => !/** @type {any} */ (e)?.notice).at(-1) ?? res.errors?.at(-1) ?? null; // a notice about a cap never hides a failure
      const more = (res.errors?.length ?? 0) > 1 ? ` (and ${/** @type {unknown[]} */ (res.errors).length - 1} more)` : "";
      if (!isCancelled(last)) this.setStatus(last ? `${describe(last)}${more}` : `Jira: refreshed at ${new Date(nowMs).toLocaleTimeString()}`, last ? "problem" : "ok"); // a cleared token keeps its CLEARED_MSG line (F-d359c20615)
    } catch (e) {
      if (e instanceof JiraError && !isCancelled(e)) {
        // A failed connect — the cloud ID lookup among them — cools down too: an offline device
        // must not send the failing request again on every panel focus (F-ddbe6526f0).
        coolDown(this.session, Date.now() + cooldownMs(e));
      }
      if (!isCancelled(e)) this.setStatus(describe(e)); // F-d359c20615: CLEARED_MSG stays
    } finally {
      this.session.running = false;
    }
  }

  /** blockedBy() is the one owner of every gate; a round and the Embed command give it the same facts. @param {number | null} round @param {ReturnType<typeof readAuth>} auth */
  blocked(round, auth) {
    return blockedBy({ now: Date.now(), round, running: this.session.running, authHalt: this.session.authHalt, hasToken: Boolean(auth?.token), hasSite: Boolean(normalizeSite(this.cfg.site)), siteMismatch: this.siteMismatch(), localCooldownUntil: this.session.localCooldownUntil });
  }

  /** The status line for a manual refresh or an Embed that blockedBy() kept from starting. @param {NonNullable<ReturnType<typeof blockedBy>>} why */
  blockedLine(why) {
    switch (why) {
      case "auth-halt": return "Jira: token rejected — open Jira settings and enter a new token.";
      case "cooldown": return `Jira: paused after a gateway error until ${new Date(this.session.localCooldownUntil).toLocaleTimeString()}.`;
      case "running": return "Jira: a refresh is already running.";
      default: return this.initialStatus().text; // no token, a site mismatch or no site; "recent" never blocks a manual run
    }
  }

  /**
   * A cleared or replaced token, a new site or cloud ID, or an unload stops a client before its next
   * request (F-d359c20615 / F-ffcc3f16a2); a round stops at a config save too, see runRefresh. The identity rule is device.js's identityChanged; an
   * auth without a cloud ID compares site and token only, so storing the looked-up ID does not
   * cancel (thymer-jira-by7.7). @param {import("./src/device.js").Auth} auth
   */
  cancelSignal(auth) {
    return () => this.unloaded || identityChanged(readAuth(), normalizeSite(auth.site), auth.token, auth.cloudId);
  }

  /** The one owner of the paste timer set: drops any pending timer for the line, then arms a new one, so every keystroke event pushes the conversion back. @param {string} lineGuid @param {number} [restarts] */
  armPaste(lineGuid, restarts = 0) {
    const pending = this.pasteTimers.get(lineGuid);
    if (pending) clearTimeout(pending);
    this.pasteTimers.set(lineGuid, setTimeout(() => {
      this.pasteTimers.delete(lineGuid);
      this.dispatch(runPaste(this.pasteDeps(), lineGuid, restarts));
    }, PASTE_DEBOUNCE_MS));
  }

  /**
   * The collaborators src/paste.js runs with (thymer-jira-4mg). Everything that can change
   * between runs is a function read at gate time; the restart schedule keeps its timers in
   * pasteTimers so onUnload drains them like any other entry (thymer-jira-2on).
   * @returns {import("./src/paste.js").PasteDeps}
   */
  pasteDeps() {
    return {
      store: () => this.store,
      auth: () => readAuth(),
      cfg: () => this.cfg,
      session: this.session,
      connect: async (/** @type {{ site: string, token: string, cloudId?: string }} */ a) => { const c = await connect({ site: a.site, token: a.token, cloudId: a.cloudId, pace: this.pace, cancelled: this.cancelSignal(a) }); rememberCloudId(a, c); return c; }, // fetch defaults to globalThis.fetch inside jira.js (thymer-jira-rv0)
      setStatus: (/** @type {string} */ text) => this.setStatus(text), // paste messages are all problems or hints of their own: no tone
      describe,
      schedule: (/** @type {string} */ lineGuid, /** @type {number} */ restarts) => {
        // A pending timer (a newer keystroke) re-runs the paste anyway; overwriting it would orphan it past onUnload.
        if (this.unloaded || this.pasteTimers.has(lineGuid)) return;
        this.armPaste(lineGuid, restarts);
      },
      siteMismatch: () => this.siteMismatch(), // a function, not the value at wiring time — the gate reads it live on every run (60w)
      claimsLine: (segments) => this.lineCommands?.claimsLine(segments) ?? false,
    };
  }

  /** The members src/settings.js uses; `describe` and the client factory keep fetch out of it. */
  owner() {
    return {
      stored: () => readConfig(this.liveConf()),
      buildJira: (/** @type {{ site: string, token: string, cloudId?: string, cancelled?: () => boolean }} */ a) => connect({ site: a.site, token: a.token, cloudId: a.cloudId, pace: this.pace, cancelled: a.cancelled }), // forwards the optional stop signal; settings passes none (Test connection runs on a typed token before writeAuth). fetch defaults to globalThis.fetch inside jira.js (thymer-jira-rv0)
      saveSettings: (/** @type {Config} */ next) => /** @type {any} */ (globalThis)[saveKey(this.getGuid())]?.(next) ?? this.saveSettings(next),
      openNote: () => this.settingsNote,
      noteName: (/** @type {string} */ guid) => recordName(this.data, guid),
      describe,
      setStatus: (/** @type {string} */ text, /** @type {import("./src/device.js").StatusTone | undefined} */ tone) => this.setStatus(text, tone),
    };
  }

  /** Persists the shared config, after the result regions of dropped queries are cleared; Thymer reloads every device when it changes, so an unchanged config is not saved. Until then only the targets are current here, so an upsert in flight keeps its site. One save at a time: a second one throws, since a queued one would run after the reload, in an unloaded instance (ub82). A save that changes what notes show, or cuts a round short, marks the next instance to run one. @param {Config} next @returns {Promise<boolean>} */
  async saveSettings(next) {
    const me = this.data.getPluginByGuid(this.getGuid()); // the SDK types this nullable; a null means nothing to save onto
    if (!me) return false;
    if (this.saving) throw new Error("another save is running; try again in a moment");
    const current = this.liveConf();
    if (JSON.stringify(readConfig(current)) === JSON.stringify(readConfig({ ...current, custom: next }))) {
      // No reload will follow, so do here what a load does: a token typed into the panel must take effect.
      this.session.authHalt = false;
      const idle = this.initialStatus();
      this.setStatus(idle.text, idle.ok ? "ok" : "problem");
      this.dispatch(this.checkPage());
      return true;
    }
    const busy = this.session.running; // read before the first await: this save cancels that round
    this.saving = true;
    try {
      const stored = readConfig(this.liveConf()).targets;
      await this.clearDroppedRegions(stored, next.targets); // before the save: it reloads every device
      const conf = this.liveConf();
      const fill = busy || changedQueries(next.targets, stored).length > 0 || plainSettings(readConfig(conf)) !== plainSettings(readConfig({ ...conf, custom: next }));
      const g = /** @type {any} */ (globalThis);
      if (fill) g[FILL] = this.getGuid(); // before the save: the new instance loads before it resolves (ub82)
      let saved = false;
      try {
        saved = (await me.saveConfiguration({ ...conf, custom: { ...(conf.custom ?? {}), site: next.site, template: next.template, level: next.level, targets: next.targets, fields: next.fields } })) !== false;
      } finally {
        if (fill && !saved) delete g[FILL];
      }
      if (saved) this.cfg = { ...this.cfg, targets: next.targets };
      return saved;
    } finally {
      this.saving = false;
    }
  }
}