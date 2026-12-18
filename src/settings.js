// @ts-check
// The settings screen (CUJ 1): it draws, and the plugin it is given keeps the config, the
// client factory and the status bar. Adapted from ../thymer-todo/src/settings.js. This
// module never calls fetch: Test connection goes through owner.buildJira(), the jira
// client, and secrets go through device.js only.

import { DEFAULT_FIELDS, LEVELS, QUERY_LEVELS, makeTarget, normalizeSite, render, unknownTokens } from "./issue.js";
import { JiraError } from "./jira.js";
import { CLEARED_MSG, identityChanged, readAuth, writeAuth, clearAuth, clearCount, replaceAuth } from "./device.js";

/** @typedef {import("../plugin.js").Level} Level */
/** @typedef {import("../plugin.js").Target} Target */
/** @typedef {import("../plugin.js").Config} Config */
/** @typedef {import("../plugin.js").Session} Session */
/** @typedef {import("./jira.js").Client} Client */

/**
 * The plugin members the screen uses.
 * @typedef {object} Owner
 * @property {() => Config} cfg the current shared configuration
 * @property {(a: { site: string, token: string, cloudId?: string, cancelled?: () => boolean }) => Promise<Client>} buildJira builds a gateway client from fresh field values; the screen passes no `cancelled` — it runs on a typed token before writeAuth (F-d359c20615)
 * @property {(next: Config) => Promise<boolean>} saveSettings persists the shared config
 * @property {() => Target[]} storedTargets the targets the shared config holds now, read live (a line command may have saved one since the panel opened)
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

/** @returns {Array<[string, string]>} the level options of a select */
const levelOptions = (levels = LEVELS) => levels.map((l) => /** @type {[string, string]} */ ([l, l]));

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

/**
 * Resolves the comma-separated entries one level's input holds against the site's field list: an id
 * match first, then a case-insensitive name match, stores { id, name }. An unmatched entry shaped like
 * customfield_<digits> is kept with name = id and a warning (a team-managed field may be missing from
 * the list); any other unmatched entry is refused by name. Exported so a test pins the rule.
 * @param {string} text @param {Array<{ id: string, name: string }>} known
 * @returns {{ refused: string } | { list: import("./issue.js").Field[], warnings: string[] }}
 */
export function resolveFieldEntries(text, known) {
  /** @type {import("./issue.js").Field[]} */ const list = [];
  /** @type {string[]} */ const warnings = [];
  for (const entry of entriesOf(text)) {
    const hit = known.find((f) => f.id === entry) ?? known.find((f) => f.name.toLowerCase() === entry.toLowerCase());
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

/**
 * The one identity-reset effect (F-50ce7056c2): Test connection and Save used to carry the same
 * three-statement reset twice; both route through here, so the effect can never drift from the
 * rule in identityChanged. A change re-reads timeZone from me() and drops the old org's cached
 * issues — keys like "ABC-1" can exist in two sites (thymer-jira-xis).
 * @param {Session} session
 * @param {{ site: string, token: string, cloudId?: string } | null} stored the auth read before the change
 * @param {string} site @param {string} token @param {string} [cloudId] as identityChanged takes them
 */
function resetIdentity(session, stored, site, token, cloudId) {
  if (!identityChanged(stored, site, token, cloudId)) return;
  session.timeZone = null;
  session.issueCache.clear();
  session.notFound.clear();
}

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
  const base = owner.cfg();
  /** @type {Config} */ const cfg = { ...base, targets: base.targets.map((t) => ({ ...t })) };

  const field = (/** @type {string} */ label, /** @type {HTMLElement} */ input) => h("label", { style: "display:block;margin:8px 0" }, `${label} `, input);
  const input = (/** @type {Props} */ props, /** @type {(v: string) => void} */ on) => {
    const el = /** @type {HTMLInputElement} */ (h("input", props));
    el.oninput = () => on(el.value);
    return el;
  };
  const select = (/** @type {Array<[string, string]>} */ options, /** @type {string} */ value, /** @type {(v: string) => void} */ on, /** @type {string} */ label) => {
    const el = /** @type {HTMLSelectElement} */ (h("select", { ariaLabel: label }, ...options.map(([v, t]) => h("option", { value: v, textContent: t, selected: v === value }))));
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
  const preview = h("p", { style: "margin:2px 0 8px 76px;color:#888" });
  /** @type {Level} */ let level = LEVELS.includes(cfg.level) ? cfg.level : "minimal";
  const levelSelect = select(levelOptions(), level, (v) => (level = /** @type {Level} */ (v)), "Default level");

  // Fields per level: each level lists only what it adds to the level below (kvl7.22).
  const storedFields = base.fields ?? DEFAULT_FIELDS;
  /** The text each input showed when the panel opened: a level whose text is unchanged makes no fields() call. @type {Record<string, string>} */
  const openText = Object.fromEntries(LEVELS.map((l) => [l, storedFields[/** @type {Level} */ (l)].map((f) => f.name).join(", ")]));
  const fieldInputs = Object.fromEntries(LEVELS.map((l) => [l, input({ type: "text", value: openText[l], placeholder: "Jira field names or ids, comma-separated", ariaLabel: `Fields ${l}` }, () => drawFieldPreview())]));
  const fieldPreview = h("p", { style: "margin:2px 0 8px 0;color:#888;white-space:pre-line" });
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
  /** The ids the panel opened with: Save adds a stored target whose id is not among them (added by a line command meanwhile), never one removed here (kvl7.24, F24-2). */
  const openIds = new Set(targets.map((t) => t.id));
  const rowsBox = h("div");
  const drawRows = () => {
    rowsBox.replaceChildren(...targets.map((t, i) => {
      return h("div", { style: "margin:6px 0;padding:6px;border:1px solid #8884" },
        field("JQL", input({ type: "text", value: t.jql, placeholder: "project = DEMO AND updated >= ...", ariaLabel: "JQL" }, (v) => (t.jql = v))),
        field("Level", select(levelOptions(QUERY_LEVELS), t.level, (v) => (t.level = /** @type {Target["level"]} */ (v)), "Target level")),
        field("Note", h("span", { ariaLabel: "Result note", textContent: t.note ? owner.noteName(t.note) || "Missing note" : "No note chosen" })),
        h("button", { textContent: "Use the open note", onclick: () => {
          const guid = owner.openNote();
          if (!guid) return say("There is no open note: open the note for this query, then reopen Settings.");
          t.note = guid;
          drawRows();
        } }),
        h("button", { textContent: "Remove", onclick: () => { targets.splice(i, 1); drawRows(); } }),
      );
    }));
  };
  drawRows();

  const status = h("p", { role: "status", style: "margin:8px 0" }); // a live region: Test connection and Save results reach screen readers (F-9a2b1beb9f)
  /** @param {string} text @param {import("./device.js").StatusTone} [tone] "ok": a success message, for the status bar icon */
  const say = (text, tone) => { status.textContent = text; owner.setStatus(text, tone); };
  const drawPreview = () => {
    preview.textContent = session.lastIssue ? render(templateInput.value, session.lastIssue) : "(a preview appears here once a ticket has been synced)";
  };
  drawPreview();

  /** One of Test connection and Save at a time: a second click during the await would compare-and-set against the first one's writes (d75). */
  let busy = false;
  /**
   * A button whose click runs `fn` unless an action already runs; while it runs it is disabled and says `busyLabel`.
   * @param {string} label @param {string} busyLabel @param {() => Promise<unknown>} fn
   */
  const action = (label, busyLabel, fn) => {
    const btn = /** @type {HTMLButtonElement} */ (h("button", { textContent: label }));
    btn.onclick = () => void (async () => {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      btn.textContent = busyLabel;
      try { await fn(); } finally { busy = false; btn.disabled = false; btn.textContent = label; }
    })(); // the call parens matter: without them the click voids an uncalled async function (thymer-jira-u47)
    return btn;
  };

  // Test connection: resolves the cloud ID if needed, calls me(), and stores what it learned.
  const testButton = action("Test connection", "Testing…", async () => {
    const site = normalizeSite(siteInput.value);
    const stored = readAuth();
    const since = clearCount(); // read with `stored`: a Clear during the test wins even with nothing stored (uwio)
    const tok = tokenInput.value.trim() || stored?.token || "";
    if (!site || !tok) return say("Enter the site and a token first.");
    try {
      // The untouched opening value is not intent for a new site: me() then resolves the field's
      // site's own cloud ID instead of testing against the old org (F-4d942235e8).
      const jira = await owner.buildJira({ site, token: tok, cloudId: cloudIdToSave(stored, site, cloudIdInput.value.trim(), openCloudId) || undefined });
      const me = await jira.me();
      // Persist exactly what just passed — never the possibly stale stored pair — so a
      // cleared authHalt can never re-arm the old token (review F1).
      // Only over the pair read before the await: a Clear token during the test wins (thymer-jira-by7.6).
      if (!replaceAuth(stored, { site, token: tok, cloudId: jira.cloudId }, since)) return say("The stored token changed during the test; nothing was stored.");
      resetIdentity(session, stored, site, tok, jira.cloudId); // the one rule lives in identityChanged (thymer-jira-map / F-50ce7056c2)
      session.authHalt = false; // a pass clears the halt on this device
      showStored();
      say(`Connected as ${me?.displayName || me?.accountId || "unknown account"}.`, "ok");
    } catch (e) {
      if (e instanceof JiraError && e.kind === "cloud-id") say("Could not find the cloud ID automatically — paste it into the Cloud ID field, then test again.");
      else say(owner.describe(e));
    }
  });

  // Clear token is the only way to delete the stored secret; an empty token field never overwrites it.
  const clearButton = /** @type {HTMLButtonElement} */ (h("button", {
    textContent: "Clear token", hidden: !auth, onclick: () => {
      clearAuth();
      tokenInput.value = "";
      showStored();
      say(CLEARED_MSG, "ok");
    },
  }));

  const saveButton = action("Save", "Saving…", async () => {
    const site = normalizeSite(siteInput.value);
    if (!site) return say("Enter the site first.");
    const stored = readAuth();
    const newToken = tokenInput.value.trim();
    const tok = newToken || stored?.token || "";
    if (!tok) return say("Enter the API token to save.");
    // G6: a failed save says so in one line instead of rejecting silently (review F3).
    // A half-filled row is never dropped without a word (review F8): untouched empty rows
    // carry no intent and still go quietly.
    // The panel's targets plus the stored ones it never saw: a line command may have saved one while the panel was open (kvl7.24).
    const kept = [...targets, ...owner.storedTargets().filter((t) => !openIds.has(t.id))].filter((t) => t.jql.trim() || t.note);
    if (kept.some((t) => !t.jql.trim() || !t.note)) return say("A target is missing its JQL query or its note — complete it or press Remove before saving.");
    // Two queries on one note would fight over its result region, so Save refuses the pair before any write.
    const seenNotes = new Set();
    for (const t of kept) {
      if (seenNotes.has(t.note)) return say("Two sync targets share one note — give each target its own note before saving.");
      seenNotes.add(t.note);
    }
    // The auth lands on this device BEFORE the config: Thymer reloads every device when the
    // config saves, and a reloaded plugin must never meet the old pair next to the new site
    // (thymer-jira-840 / S7). A failed or throwing save restores what was stored before — or
    // clears it when there was none.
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
        const got = resolveFieldEntries(fieldInputs[l].value, known);
        if ("refused" in got) return say(`"${got.refused}" is not a Jira field of this site (level ${l}); use a field name or id from Jira.`);
        fields[/** @type {Level} */ (l)] = got.list;
        fieldWarnings.push(...got.warnings);
      }
    }
    // A storage failure here must not vanish: silence would leave this device "needs token"
    // with no idea why (thymer-jira-nai). The message is the one thymer-jira-840 keeps.
    try { writeAuth({ site, token: tok, cloudId }); } catch { return say("The token was not stored on this device; nothing was saved."); }
    const written = readAuth();
    // Restores only over the pair this Save wrote: a Clear token or a newer Test pass during the save wins (thymer-jira-by7.6).
    const restoreAuth = () => { try { replaceAuth(written, stored); } catch { /* storage is doubly broken; keeping the new pair is the best still available */ } };
    let okSaved;
    try { okSaved = await owner.saveSettings({ site, template: templateInput.value, level, targets: kept, fields }); } catch (e) { restoreAuth(); return say(owner.describe(e)); }
    if (!okSaved) { restoreAuth(); return say("Thymer refused to save the configuration; the settings stay as they were. A note emptied by this Save fills again with the next round, or with Jira: Refresh now."); }
    showStored(); // not on the restore paths above: a failed Save keeps the field state
    resetIdentity(session, stored, site, tok, cloudId); // a new identity re-reads timeZone from me() and drops the old org's cached issues (thymer-jira-xis); the one rule lives in identityChanged (thymer-jira-map / F-50ce7056c2)
    if (newToken) session.authHalt = false;
    const unk = unknownTokens(templateInput.value);
    const warnings = [...(unk.length ? [`${unk.join(", ")} is not a known token and renders as itself.`] : []), ...fieldWarnings];
    say(warnings.length ? `Saved. Warning: ${warnings.join(" ")}` : "Settings saved.", warnings.length ? "problem" : "ok");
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
    h("p", { style: "margin:2px 0;color:#888", textContent: "Each level lists the Jira fields it adds to the level below, as names or ids, comma-separated." }),
    ...LEVELS.map((l) => field(l, fieldInputs[l])),
    fieldPreview,
    h("h4", { textContent: "Sync targets" }),
    rowsBox,
    h("button", { textContent: "Add target", onclick: () => { targets.push(makeTarget({ id: crypto.randomUUID() }, targets.length)); drawRows(); } }),
    testButton,
    clearButton,
    saveButton,
    status,
    h("p", { style: "color:#888", textContent: "The token is stored in this device's browser storage. Other plugins in this workspace can read it." }),
  );
}