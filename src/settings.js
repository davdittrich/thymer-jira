// @ts-check
// The settings screen (CUJ 1): it draws, and the plugin it is given keeps the config, the
// client factory and the status bar. Adapted from ../thymer-todo/src/settings.js. This
// module never calls fetch: Test connection goes through owner.buildJira(), the jira
// client, and secrets go through device.js only.

import { DEFAULT_FIELDS, LEVELS, QUERY_LEVELS, makeTarget, normalizeSite, render, unknownTokens } from "./issue.js";
import { JiraError } from "./jira.js";
import { CLEARED_MSG, readAuth, clearAuth, clearCount, replaceAuth } from "./device.js";

/** @typedef {import("../plugin.js").Level} Level */
/** @typedef {import("../plugin.js").Target} Target */
/** @typedef {import("../plugin.js").Config} Config */
/** @typedef {import("../plugin.js").Session} Session */
/** @typedef {import("./jira.js").Client} Client */

/**
 * The plugin members the screen uses.
 * @typedef {object} Owner
 * @property {() => Config} stored the shared config as it is stored now, read live (another panel, device or line command may have saved since the last read)
 * @property {(a: { site: string, token: string, cloudId?: string, cancelled?: () => boolean }) => Promise<Client>} buildJira builds a gateway client from fresh field values; the screen passes no `cancelled` — it runs on a typed token before writeAuth (F-d359c20615)
 * @property {(next: Config) => Promise<boolean>} saveSettings persists the shared config
 * @property {() => string | null} openNote the guid of the note that was open before this panel was created, or null
 * @property {(guid: string) => string} noteName the note's name, or "" when it is gone
 * @property {(e: unknown) => string} describe one status-bar line per error
 * @property {(text: string, tone?: import("./device.js").StatusTone) => void} setStatus writes the status bar; the tone says what the message means for the icon
 */

/** @typedef {{ type?: string, value?: string, textContent?: string, placeholder?: string, style?: string, role?: string, ariaLabel?: string, autocomplete?: string, hidden?: boolean, selected?: boolean, onclick?: () => void }} Props */

/** @param {string} tag @param {Props} [props] @param {...(Node | string)} kids */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids);
  return el;
}

/**
 * The cloud ID a Save may persist (thymer-jira-2zh): a stored cloudId belongs to exactly one
 * site. The same site keeps the typed value or falls back to the stored one; a changed identity
 * keeps only a value typed away from what the panel opened with — otherwise "" lets jira.js
 * resolve the new site's cloud ID (or Test connection asks for a paste). Exported so
 * test/settings.test.js fails when this rule changes.
 * @param {{ site: string, token: string, cloudId?: string } | null} stored the auth read at Save time
 * @param {string} site the normalized site being saved
 * @param {string} typed the Cloud ID field's trimmed value
 * @param {string} openCloudId the field's value when the panel opened
 */
export function cloudIdToSave(stored, site, typed, openCloudId) {
  const sameSite = stored !== null && normalizeSite(stored.site) === site;
  return sameSite ? typed || stored?.cloudId || "" : typed !== openCloudId ? typed : "";
}

/** The one reader of the Site field for Test connection and Save: the host, or "" when the text names none (a bare word is no host). @param {string} typed */
function siteHost(typed) {
  const host = normalizeSite(typed);
  return host.includes(".") ? host : "";
}
const NOT_HOST_MSG = "The site is not a host name. Enter it like example.atlassian.net.";

/**
 * Resolves the comma-separated entries one level's input holds against the site's field list: an id
 * match first, then a case-insensitive name match, stores { id, name }. An unmatched entry shaped like
 * customfield_<digits> is kept with name = id and a warning (a team-managed field may be missing from
 * the list); any other unmatched entry is refused by name. Exported so a test pins the rule.
 * The stored fields come first for a name, so an edit keeps the id a doubled name was given: Jira can
 * hold two fields of one name. A stored field counts only while its id is in known, since another
 * site or a re-made field has another id; each stored field is taken once, so "Team, Team" keeps both.
 * @param {string} text @param {Array<{ id: string, name: string }>} known
 * @param {Array<{ id: string, name: string }>} [stored] the level's own fields, then the other levels'
 * @returns {{ refused: string } | { list: import("./issue.js").Field[], warnings: string[] }}
 */
export function resolveFieldEntries(text, known, stored = []) {
  /** @type {import("./issue.js").Field[]} */ const list = [];
  /** @type {string[]} */ const warnings = [];
  const lower = (/** @type {string} */ s) => s.toLowerCase();
  for (const entry of entriesOf(text)) {
    const kept = stored.find((f) => known.some((k) => k.id === f.id) && !list.some((x) => x.id === f.id) && lower(f.name) === lower(entry));
    const hit = known.find((f) => f.id === entry) ?? (kept && known.find((f) => f.id === kept.id)) ?? known.find((f) => lower(f.name) === lower(entry));
    if (hit) list.push({ id: hit.id, name: hit.name });
    else if (/^customfield_\d+$/.test(entry)) {
      list.push({ id: entry, name: entry });
      warnings.push(`${entry} is not in the field list of this site and is kept as typed`);
    } else return { refused: entry };
  }
  return { list, warnings };
}

/** The non-empty, trimmed entries of one comma-separated input. @param {string} text */
const entriesOf = (text) => text.split(",").map((e) => e.trim()).filter(Boolean);

/** The settings other than the queries, as one comparable text. @param {Config} c */
export const plainSettings = (c) => JSON.stringify([c.site, c.template, c.level, c.fields]);

/** The preview's sample before a ticket has synced; the shapes follow tokenValue in issue.js. */
const SAMPLE_ISSUE = {
  key: "DEMO-123",
  fields: {
    summary: "Fix the login bug",
    status: { name: "In Progress", statusCategory: { name: "In Progress" } },
    assignee: { displayName: "Dee" },
    reporter: { displayName: "Sam" },
    priority: { name: "High" },
    issuetype: { name: "Bug" },
    resolution: { name: "Done" },
    fixVersions: [{ name: "1.0" }],
  },
};

/**
 * Draws the settings panel into `panel`. Called once per opening by plugin.js.
 * @param {Owner} owner
 * @param {PluginPanel} panel
 * @param {Session} session
 */
export async function openSettings(owner, panel, session) {
  const root = panel.getElement();
  if (!root) return;
  panel.setTitle("Jira");

  const auth = readAuth();
  const base = owner.stored(); // what the panel draws is what Save compares with, so no difference goes unseen
  let baseline = plainSettings(base);
  /** @type {Config} */ const cfg = { ...base, targets: base.targets.map((t) => ({ ...t })) };

  const field = (/** @type {string} */ label, /** @type {HTMLElement} */ input) => h("label", { style: "display:block;margin:8px 0" }, `${label} `, input);
  const input = (/** @type {Props} */ props, /** @type {(v: string) => void} */ on) => {
    const el = /** @type {HTMLInputElement} */ (h("input", props));
    el.oninput = () => on(el.value);
    return el;
  };
  const select = (/** @type {readonly string[]} */ options, /** @type {string} */ value, /** @type {(v: string) => void} */ on, /** @type {string} */ label) => {
    const el = /** @type {HTMLSelectElement} */ (h("select", { ariaLabel: label }, ...options.map((v) => h("option", { value: v, textContent: v, selected: v === value }))));
    el.onchange = () => on(el.value);
    return el;
  };

  // Save reads the field's value itself; mirroring every keystroke into cfg was dead state (thymer-jira-rv0 / S20).
  const siteInput = /** @type {HTMLInputElement} */ (h("input", { type: "text", value: cfg.site || auth?.site || "", placeholder: "<site>.atlassian.net", ariaLabel: "Site" }));
  const tokenInput = /** @type {HTMLInputElement} */ (h("input", { type: "password", autocomplete: "off", placeholder: auth ? "stored on this device; type to replace" : "API token", ariaLabel: "API token" }));
  const cloudIdInput = /** @type {HTMLInputElement} */ (h("input", { type: "text", value: auth?.cloudId ?? "", placeholder: "looked up by Test connection, or paste it", ariaLabel: "Cloud ID" }));
  /** The Cloud ID shown when the panel opened, or learned since: a Save changing identity without touching it means "stale" (thymer-jira-2zh / F-4d942235e8). */
  let openCloudId = auth?.cloudId ?? "";
  /** The one writer of the field state (22s.3): the Cloud ID field, openCloudId and Clear token follow the stored pair, so a Clear during an await wins. */
  const showStored = () => {
    const now = readAuth();
    cloudIdInput.value = now?.cloudId ?? "";
    openCloudId = cloudIdInput.value; // a later site change is judged against what the field now shows (F-4d942235e8)
    clearButton.hidden = !now;
  };
  const templateInput = input({ type: "text", value: cfg.template, ariaLabel: "Template" }, () => drawPreview());
  const preview = h("p", { style: "margin:2px 0 8px 76px;opacity:.8" });
  /** @type {Level} */ let level = cfg.level;
  const levelSelect = select(LEVELS, level, (v) => (level = /** @type {Level} */ (v)), "Default level");

  // Fields per level: each level lists only what it adds to the level below (kvl7.22).
  const storedFields = base.fields ?? DEFAULT_FIELDS;
  /** The text each input showed when the panel opened: a level whose text is unchanged makes no fields() call. @type {Record<string, string>} */
  // A name with a comma opens as its id: entriesOf splits the input at every comma.
  const openText = Object.fromEntries(LEVELS.map((l) => [l, storedFields[/** @type {Level} */ (l)].map((f) => (f.name.includes(",") ? f.id : f.name)).join(", ")]));
  const fieldInputs = Object.fromEntries(LEVELS.map((l) => [l, input({ type: "text", value: openText[l], placeholder: "Jira field names or ids, comma-separated", ariaLabel: `Fields ${l}` }, () => drawFieldPreview())]));
  const fieldPreview = h("p", { style: "margin:2px 0 8px 0;opacity:.8;white-space:pre-line" });
  /** One line per level: the entries typed so far, cumulative, as the level will hold them. */
  const drawFieldPreview = () => {
    /** @type {string[]} */ const lines = [];
    /** @type {string[]} */ let upTo = [];
    for (const l of LEVELS) {
      upTo = [...upTo, ...entriesOf(fieldInputs[l].value)];
      lines.push(`${l}: ${upTo.join(", ")}`);
    }
    fieldPreview.textContent = lines.join("\n");
  };
  drawFieldPreview();

  // Targets: JQL, level, result note. The open note was read by the plugin before this panel existed.
  /** @type {Target[]} */ const targets = cfg.targets; // already a per-panel copy, made once above (thymer-jira-rv0)
  /** The targets as last opened or saved, by id: only an unknown stored id is added, so a removed one stays removed, and only an unedited row takes the stored one (kvl7.24, F24-2, ub82, 5yry). */
  const openTargets = new Map(base.targets.map((t) => [t.id, JSON.stringify(t)]));
  const rowsBox = h("div");
  /** The Remove button of each row, in row order: where the focus goes after a Remove. @type {HTMLElement[]} */ let removeButtons = [];
  const drawRows = () => {
    removeButtons = [];
    rowsBox.replaceChildren(...targets.map((t, i) => {
      const note = h("span", { textContent: t.note ? owner.noteName(t.note) || "Missing note" : "No note chosen" });
      const remove = h("button", { textContent: "Remove", onclick: () => { targets.splice(i, 1); drawRows(); (removeButtons[i] ?? addButton).focus(); } });
      removeButtons.push(remove);
      return h("div", { role: "group", ariaLabel: `Query ${i + 1}`, style: "margin:6px 0;padding:6px;border:1px solid color-mix(in srgb, currentColor 25%, transparent)" },
        field("JQL", input({ type: "text", value: t.jql, placeholder: "project = DEMO AND updated >= ...", ariaLabel: "JQL" }, (v) => (t.jql = v))),
        field("Level", select(QUERY_LEVELS, t.level, (v) => (t.level = /** @type {Target["level"]} */ (v)), "Query level")),
        field("Note", note),
        field("Form", h("span", { textContent: t.form })),
        h("button", { textContent: "Use the open note", onclick: () => {
          const guid = owner.openNote();
          if (!guid) return say("There is no open note: open the note for this query, then reopen Settings.");
          t.note = guid;
          const name = owner.noteName(guid);
          note.textContent = name || "Missing note"; // no redraw: the focus stays on this button
          // A live region, and "keep" leaves the status icon alone: the change is a hint, not a problem.
          say(name ? `The query will use the note ${name}. Select Save to finish.` : "The query will use the open note. Select Save to finish.", "keep");
        } }),
        remove,
      );
    }));
  };
  drawRows();
  const addButton = h("button", { textContent: "Add query", onclick: () => { targets.push(makeTarget({ id: crypto.randomUUID() }, targets.length)); drawRows(); } });

  const status = h("p", { role: "status", style: "margin:8px 0" }); // a live region: Test connection and Save results reach screen readers (F-9a2b1beb9f)
  /** @param {string} text @param {import("./device.js").StatusTone} [tone] "ok": a success message, for the status bar icon */
  const say = (text, tone) => { status.textContent = text; owner.setStatus(text, tone); };
  const drawPreview = () => {
    preview.textContent = session.lastIssue ? render(templateInput.value, session.lastIssue) : `Example: ${render(templateInput.value, SAMPLE_ISSUE)}`;
  };
  drawPreview();

  /** One of Test connection and Save at a time: a second click during the await would compare-and-set against the first one's writes (d75). */
  let busy = false;
  /**
   * A button whose click runs `fn` unless an action already runs; while it runs it is marked disabled and says `busyLabel`.
   * @param {string} label @param {string} busyLabel @param {() => Promise<unknown>} fn
   */
  const action = (label, busyLabel, fn) => {
    const btn = /** @type {HTMLButtonElement} */ (h("button", { textContent: label }));
    btn.onclick = () => void (async () => {
      if (busy) return;
      busy = true;
      btn.ariaDisabled = "true"; // not `disabled`, which drops the focus; `busy` stops a second click
      btn.textContent = busyLabel;
      try { await fn(); } finally { busy = false; btn.ariaDisabled = null; btn.textContent = label; }
    })(); // the call parens matter: without them the click voids an uncalled async function (thymer-jira-u47)
    return btn;
  };

  // Test connection: resolves the cloud ID if needed, calls me(), and stores what it learned.
  const testButton = action("Test connection", "Testing…", async () => {
    const site = siteHost(siteInput.value);
    const stored = readAuth();
    const since = clearCount(); // read with `stored`: a Clear during the test wins even with nothing stored (uwio)
    const tok = tokenInput.value.trim() || stored?.token || "";
    if (!siteInput.value.trim() || !tok) return say("Enter the site and a token first.");
    if (!site) return say(NOT_HOST_MSG);
    try {
      // The untouched opening value is not intent for a new site: me() then resolves the field's
      // site's own cloud ID instead of testing against the old org (F-4d942235e8).
      const jira = await owner.buildJira({ site, token: tok, cloudId: cloudIdToSave(stored, site, cloudIdInput.value.trim(), openCloudId) || undefined });
      const me = await jira.me();
      // Persist exactly what just passed — never the possibly stale stored pair — so a
      // cleared authHalt can never re-arm the old token (review F1).
      // Only over the pair read before the await: a Clear token during the test wins (thymer-jira-by7.6).
      if (!replaceAuth(stored, { site, token: tok, cloudId: jira.cloudId }, since)) return say("The stored token changed during the test; nothing was stored.");
      session.authHalt = false; // the same token can pass again; a new one lifts the halt in sessionAuth
      showStored();
      const next = normalizeSite(owner.stored().site) === site ? "" : ` Links will open https://${site}. Select Save to finish.`;
      say(`Connected as ${me.displayName || me.accountId}.${next}`, "ok");
    } catch (e) {
      if (e instanceof JiraError && e.kind === "cloud-id") say(`Thymer could not look up the cloud ID. Open https://${site}/_edge/tenant_info in a browser, copy the cloudId value into Cloud ID, then select Test connection again.`);
      else say(owner.describe(e));
    }
  });

  // Clear token is the only way to delete the stored secret; an empty token field never overwrites it.
  const clearButton = /** @type {HTMLButtonElement} */ (h("button", {
    textContent: "Clear token", hidden: !auth, onclick: () => {
      clearAuth();
      tokenInput.value = "";
      showStored();
      tokenInput.focus(); // this button is hidden now
      say(CLEARED_MSG, "ok");
    },
  }));

  const saveButton = action("Save", "Saving…", async () => {
    const site = siteHost(siteInput.value);
    if (!site) return say(siteInput.value.trim() ? NOT_HOST_MSG : "Enter the site first.");
    const stored = readAuth();
    const since = clearCount(); // read with `stored`: a Clear during the field lookup wins even with nothing stored (dors)
    const newToken = tokenInput.value.trim();
    const tok = newToken || stored?.token || "";
    if (!tok) return say("Enter the API token to save.");
    // A cloudId belongs to one site. When the stored pair's site differs from the one being
    // saved, only a value changed away from the stale initial carries intent; otherwise "" lets
    // jira.js resolve the new site's cloud ID (or Test connection asks for a paste) — Save can
    // never persist the old site's cloud under the new identity (thymer-jira-2zh).
    const cloudId = cloudIdToSave(stored, site, cloudIdInput.value.trim(), openCloudId);
    // Changed field inputs resolve once against the site's field list, before any write: a refusal or a failed call changes nothing.
    const fields = { ...storedFields };
    /** @type {string[]} */ const fieldWarnings = [];
    const changed = LEVELS.filter((l) => fieldInputs[l].value !== openText[l]);
    if (changed.length) {
      /** @type {Array<{ id: string, name: string }>} */ let known;
      try { known = await (await owner.buildJira({ site, token: tok, cloudId: cloudId || undefined })).fields(); } catch (e) { return say(owner.describe(e)); }
      for (const l of changed) {
        const own = storedFields[/** @type {Level} */ (l)];
        const others = LEVELS.filter((o) => o !== l).flatMap((o) => storedFields[/** @type {Level} */ (o)]);
        const got = resolveFieldEntries(fieldInputs[l].value, known, [...own, ...others]);
        if ("refused" in got) return say(`"${got.refused}" is not a Jira field of this site (level ${l}); use a field name or id from Jira.`);
        fields[/** @type {Level} */ (l)] = got.list;
        fieldWarnings.push(...got.warnings);
      }
    }
    // G6: a failed save says so in one line instead of rejecting silently (review F3).
    // A half-filled row is never dropped without a word (review F8): untouched empty rows
    // carry no intent and still go quietly.
    // The panel's targets plus the stored ones it never saw: a line command may have saved one, or replaced the query of a row, while the panel was open (kvl7.24, ub82).
    // Read after the last await before the save, or a target stored during the field lookup is lost (ub82).
    const current = owner.stored();
    if (plainSettings(current) !== baseline) return say("The settings were changed in another panel or on another device. Reopen Settings, then make your change again.");
    const live = current.targets;
    const rows = targets.map((t) => (JSON.stringify(t) === openTargets.get(t.id) && live.find((s) => s.id === t.id)) || t);
    const kept = [...rows, ...live.filter((t) => !openTargets.has(t.id) && !targets.some((r) => r.id === t.id))].filter((t) => t.jql.trim() || t.note);
    if (kept.some((t) => !t.jql.trim() || !t.note)) return say("A query is missing its JQL or its note — complete it or select Remove before saving.");
    // Two queries on one note would fight over its result region, so Save refuses the pair before any write.
    const seenNotes = new Set();
    for (const t of kept) {
      if (seenNotes.has(t.note)) return say("Two queries share one note — give each query its own note before saving.");
      seenNotes.add(t.note);
    }
    // The auth lands on this device BEFORE the config: Thymer reloads every device when the
    // config saves, and a reloaded plugin must never meet the old pair next to the new site
    // (thymer-jira-840 / S7). A failed or throwing save restores what was stored before — or
    // clears it when there was none.
    // A storage failure here must not vanish: silence would leave this device "needs token"
    // with no idea why (thymer-jira-nai). The message is the one thymer-jira-840 keeps.
    try {
      if (!replaceAuth(stored, { site, token: tok, cloudId }, since)) return say("The stored token changed during the save; nothing was saved.");
    } catch { return say("The token was not stored on this device; nothing was saved."); }
    const written = readAuth();
    // Restores only over the pair this Save wrote: a Clear token or a newer Test pass during the save wins (thymer-jira-by7.6).
    const restoreAuth = () => { try { replaceAuth(written, stored); } catch { /* storage is doubly broken; keeping the new pair is the best still available */ } };
    let okSaved;
    const shown = new Map(targets.map((t) => [t.id, JSON.stringify(t)])); // the rows as sent: an edit or a removal while the save runs stays
    const sent = kept.map((t) => ({ ...t })); // the stored config never holds a row the panel still edits
    try { okSaved = await owner.saveSettings({ site, template: templateInput.value, level, targets: sent, fields }); } catch (e) { restoreAuth(); return say(owner.describe(e)); }
    if (!okSaved) { restoreAuth(); return say("Thymer refused to save the configuration; the settings stay as they were. A note emptied by this Save fills again with the next round, or with Jira: Refresh now."); }
    showStored(); // not on the restore paths above: a failed Save keeps the field state
    baseline = plainSettings(owner.stored()); // read again, not taken from the values sent: the read normalizes them
    let changedRows = false; // no redraw without a change: it would take the focus from a row
    for (const s of sent) {
      const i = targets.findIndex((t) => t.id === s.id);
      const now = JSON.stringify(s);
      if (!shown.has(s.id)) { targets.push({ ...s }); changedRows = true; }
      else if (now !== shown.get(s.id) && i >= 0 && JSON.stringify(targets[i]) === shown.get(s.id)) { targets[i] = { ...s }; changedRows = true; }
      openTargets.set(s.id, now); // never cleared: a removed id stays known
    }
    if (changedRows) drawRows();
    const unk = unknownTokens(templateInput.value);
    const now = readAuth(); // what is stored now: a round may have looked it up, or a Clear token may have removed the pair
    const noCloud = now && !now.cloudId ? ["No cloud ID is stored, so tickets may not sync: select Test connection."] : [];
    const warnings = [...noCloud, ...(unk.length ? [`${unk.join(", ")} is not a known token and renders as itself.`] : []), ...fieldWarnings];
    if (!now) say(`Saved. The token was cleared on this device; enter a new one and select Test connection.${warnings.length ? ` Warning: ${warnings.join(" ")}` : ""}`, "problem");
    else say(warnings.length ? `Saved. Warning: ${warnings.join(" ")}` : "Settings saved.", warnings.length ? "problem" : "ok");
    tokenInput.value = ""; // an empty field means "unchanged" from here on
  });

  root.replaceChildren(
    h("h3", { textContent: "Jira" }),
    field("Site", siteInput),
    field("API token", tokenInput),
    field("Cloud ID", cloudIdInput),
    field("Template", templateInput),
    preview,
    field("Default level", levelSelect),
    h("h4", { textContent: "Fields per level" }),
    h("p", { style: "margin:2px 0;opacity:.8", textContent: "Each level lists the Jira fields it adds to the level below, as names or ids, comma-separated." }),
    ...LEVELS.map((l) => field(l, fieldInputs[l])),
    fieldPreview,
    h("h4", { textContent: "Queries" }),
    rowsBox,
    addButton,
    testButton,
    clearButton,
    saveButton,
    status,
    h("p", { style: "opacity:.8", textContent: "The token is stored in this device's browser storage. Other plugins in this workspace can read it." }),
  );
}