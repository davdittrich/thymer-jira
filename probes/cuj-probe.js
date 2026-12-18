// CUJ verification tools (task thymer-jira-1zk.7). Throwaway: not bundled, not shipped.
// The runner appends this to dist/plugin.js in ONE push, so behaviour and observation share a
// single live plugin instance: the epilogue first wraps Plugin.prototype.onLoad to capture the
// instance on window.__cujSelf, then exposes every helper the runner drives over CDP. Nothing
// here reads or prints credentials; the hosted plugin reads them from localStorage itself.

try {
  const orig = plugins.Plugin.prototype.onLoad;
  plugins.Plugin.prototype.onLoad = function () {
    window.__cujGen = (window.__cujGen || 0) + 1; // every hosted instance is a new generation: old panel handles are not trustworthy across it
    window.__cujSelf = this;
    // Count the marked collections BEFORE orig.call(this) starts openStore's scan, so the count
    // reflects what existed before this run pushed anything. The runner refuses workspaces where
    // that count is above 0: cleanup() below would otherwise trash the real plugin's data (jhk.4).
    window.__cujPreexisting ??= this.data.getAllCollections().then((cols) => cols.filter((c) => { const k = c.getConfiguration()?.custom ?? {}; return k.jira_data === true || k.jira_tickets === true; }).length);
    // A workspace with data, or a count that failed, never loads the plugin: it would adopt those collections and could write to them (jhk.88).
    return window.__cujPreexisting.then((n) => { if (n === 0 && !this.unloaded) return orig.call(this); });
  };
} catch (e) {
  window.__cujWrapError = String(e);
}

window.__cuj = {
  /** Creates the scratch collection, a ticket record and a plain record. */
  async setup() {
    const data = window.__cujSelf.data;
    const col = await data.createCollection();
    if (!col) throw new Error("createCollection failed");
    (window.__cujCreated ??= []).push(col.getGuid()); // before the rename: a failed rename must not orphan it
    const conf = col.getConfiguration();
    await col.saveConfiguration({ ...conf, name: "Jira CUJ scratch" });
    const fresh = (await data.getAllCollections()).find((c) => c.getGuid() === col.getGuid()) ?? col;
    const rec = fresh.createRecord("CUJ ticket");
    const plain = fresh.createRecord("CUJ plain");
    if (!rec || !plain) throw new Error("createRecord failed");
    return { col: fresh.getGuid(), rec, plain };
  },

  /** Adds one text line; the lineitem events fire into the very instance that hosts the plugin. */
  async addLine(recGuid, text) {
    const rec = window.__cujSelf.data.getRecord(recGuid);
    if (!rec) throw new Error(`record ${recGuid} not found`);
    const line = await rec.createLineItem(null, null, "text", [{ type: "text", text }], null);
    return line ? line.guid : null;
  },

  /** The live state of one line: segments and meta props. */
  async readLine(guid) {
    const line = await window.__cujSelf.data.getLineItem(guid);
    if (!line) return null;
    return { segments: JSON.parse(JSON.stringify(line.segments ?? [])), props: JSON.parse(JSON.stringify(line.props ?? {})) };
  },

  /** Navigates a panel to an item and makes it the active panel (fires panel.navigated).
   * Reuses one harness panel per plugin instance: creating one per call exhausted the workspace's
   * panel cap, but reusing a handle across a hot push silently does nothing — the full-suite CUJ7
   * stayed on the stale page and ran a round there (both facts from 2026-12-16 runs). Generation
   * tracking closes the old panel (closePanel(handle) is verified synchronous) and creates fresh. */
  async navigate({ itemGuid, rootId, workspaceGuid }) {
    const ui = window.__cujSelf.ui;
    const go = (panel) => (itemGuid ? panel.navigateTo({ itemGuid }) : panel.navigateTo({ type: "edit_panel", rootId, subId: null, workspaceGuid }));
    let panel = window.__cujPanel ?? null;
    if (panel && window.__cujPanelGen !== window.__cujGen) {
      try { ui.closePanel(panel); } catch { /* already gone */ }
      panel = null;
    }
    if (!panel) {
      const made = await ui.createPanel();
      if (!made) throw new Error("createPanel failed");
      panel = made;
      window.__cujPanelGen = window.__cujGen;
    }
    window.__cujPanel = panel;
    await go(panel);
    ui.setActivePanel(panel);
    return true;
  },

  /** Everything the hidden "Jira data" collections hold right now. Every push can leave its
   * own marked collection behind (a fresh instance's first view may miss earlier saves), so
   * the state of all of them is merged — assertions do not depend on which one won. */
  async jiraState() {
    const cols = await window.__cujSelf.data.getAllCollections();
    /** @type {any} */ const out = { round: null, reconciled: null, watermarks: {}, linkCount: 0, linkTitles: {} };
    for (const dataCol of cols.filter((c) => c.getConfiguration()?.custom?.jira_data === true)) {
      for (const rec of await dataCol.getAllRecords()) {
        for (const line of await rec.getLineItems(false)) {
          const props = line.props ?? {};
          for (const [k, v] of Object.entries(props)) {
            if (k === "jira.round") out.round = Math.max(out.round ?? 0, Number(v));
            else if (k === "jira.reconciled") out.reconciled = Math.max(out.reconciled ?? 0, Number(v));
            else if (k.startsWith("jira.wm.")) {
              const id = k.slice("jira.wm.".length);
              const wm = Number(v);
              const prev = out.watermarks[id]?.wm ?? -1;
              if (Number.isFinite(wm) && wm >= prev) out.watermarks[id] = { wm, fp: props[`jira.fp.${id}`] ?? null };
            } else if (k === "jira.link") {
              try {
                const e = JSON.parse(String(v));
                out.linkCount += 1;
                out.linkTitles[`${e.line}|${e.key}`] = e.title;
              } catch { /* not our meta */ }
            }
          }
        }
      }
    }
    return out;
  },

  /** Ages the shared round/reconciled metas in every marked data collection. */
  async rewind({ roundAgoMs, reconciledAgoMs }) {
    const cols = await window.__cujSelf.data.getAllCollections();
    let touched = false;
    for (const dataCol of cols.filter((c) => c.getConfiguration()?.custom?.jira_data === true)) {
      for (const rec of await dataCol.getAllRecords()) {
        for (const line of await rec.getLineItems(false)) {
          const props = line.props ?? {};
          if (roundAgoMs != null && "jira.round" in props) { await line.setMetaProperty("jira.round", Date.now() - roundAgoMs); touched = true; }
          if (reconciledAgoMs != null && "jira.reconciled" in props) { await line.setMetaProperty("jira.reconciled", Date.now() - reconciledAgoMs); touched = true; }
        }
      }
    }
    return touched;
  },

  /** The records of one collection with their Jira properties. */
  async collectionRecords(colGuid) {
    const col = (await window.__cujSelf.data.getAllCollections()).find((c) => c.getGuid() === colGuid);
    if (!col) return null;
    /** @type {any[]} */ const out = [];
    for (const rec of await col.getAllRecords()) {
      /** @type {Record<string, any>} */ const props = {};
      for (const [name, read] of [["Key", (p) => p.text()], ["Jira hash", (p) => p.text()], ["Jira state", (p) => p.choiceLabel()], ["Status", (p) => p.choiceLabel()]]) {
        const p = rec.prop(name);
        if (p) props[name] = read(p);
      }
      const lines = await rec.getLineItems(false);
      out.push({ name: rec.getName(), guid: rec.guid, props, lineCount: lines.length });
    }
    return out;
  },

  /** Empties the stored content hash of one ticket record (jhk.18): plan() skips an issue whose
   * fetched hash equals "Jira hash", so a second round on an unchanged issue never reaches the
   * rewrite path unless this runs first. Label lookup mirrors src/store.js propName (id, fallback). */
  async clearHash(colGuid, key) {
    const col = (await window.__cujSelf.data.getAllCollections()).find((c) => c.getGuid() === colGuid);
    if (!col) return null;
    const conf = col.getConfiguration() ?? {};
    const labelOf = (id, fallback) => (conf.fields ?? []).find((f) => f.id === id)?.label || fallback;
    for (const rec of await col.getAllRecords()) {
      const keyProp = rec.prop(labelOf("key", "Key"));
      if ((keyProp?.text() ?? rec.getName()) !== key) continue;
      rec.prop(labelOf("jira_hash", "Jira hash"))?.set("");
      return true;
    }
    return null;
  },

  /** The ticket record of one key, on any site, in any hidden "Jira tickets" collection: its stored stamp and the text of every body line. */
  async ticketRecord(key) {
    const cols = await window.__cujSelf.data.getAllCollections();
    /** @type {any} */ let rec = null;
    for (const col of cols.filter((c) => c.getConfiguration()?.custom?.jira_tickets === true)) {
      rec = (await col.getAllRecords()).find((r) => (r.prop("Jira id")?.text() ?? "").endsWith(`/${key}`)) ?? rec;
    }
    if (!rec) return null;
    const lines = await rec.getLineItems(false);
    return { guid: rec.guid, hash: rec.prop("Jira hash")?.text() ?? "", texts: lines.map((l) => (l.segments ?? []).map((s) => (typeof s.text === "string" ? s.text : JSON.stringify(s.text))).join("")).filter(Boolean) };
  },

  /** Trashes the collections setup() created (by GUID) and the hidden data and tickets collections by their
   * markers via the app's own trashPlugin() (recoverable from Thymer Trash). Markers alone do NOT prove harness
   * ownership: a workspace with the real plugin installed carries jira_data/jira_tickets too, so
   * run-cuj.mjs must refuse such workspaces first (window.__cujPreexisting) — this trashes every
   * marked collection it sees. Nothing is renamed and no marker is cleared: those writes once
   * triggered a reload storm that multiplied the collections (thymer-jira-k43). */
  async cleanup() {
    const ui = window.__cujSelf.ui;
    if (window.__cujPanel) { try { ui.closePanel(window.__cujPanel); } catch { /* already gone */ } window.__cujPanel = null; } // closePanel(handle) removes synchronously (verified live)
    const cols = await window.__cujSelf.data.getAllCollections();
    /** @type {string[]} */ const out = [];
    for (const c of cols) {
      const custom = c.getConfiguration()?.custom ?? {};
      if (!window.__cujCreated?.includes(c.getGuid()) && custom.jira_data !== true && custom.jira_tickets !== true) continue;
      try {
        const v = c.trashPlugin(); // fire-and-forget swallowed rejections: runs 2-4 logged "trashed" for collections that stayed alive
        if (v && typeof v.then === "function") await v;
        out.push(`${c.getName()}[${c.getGuid().slice(0, 6)}]=trashed`);
      } catch (e) { out.push(`${c.getName()}[${c.getGuid().slice(0, 6)}]=ERR:${String((e && (e.message || e))).slice(0, 80)}`); }
      await new Promise((r) => setTimeout(r, 800)); // small paced batches per the workspace-incident rules
    }
    return out.join(" ") || "nothing harness-owned in view";
  },
};
