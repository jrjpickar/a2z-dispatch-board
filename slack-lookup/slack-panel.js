/* Slack conversations panel. Used by the board (HTTP adapter, real Slack through the server) and by the local sandbox
 * (fixture adapter, synthetic data). One drawer attached to <body>, outside the job table,
 * so board polling and re-renders never rebuild it and never lose its state or unsaved board edits.
 * All message text goes in through textContent: content can never become markup.
 * Per-job state (terms, results, selection, decisions) is kept in a Map keyed by job id; nothing is shared.
 * Adapted, with attribution, from the a2zestimatingdesk Slack sandbox panel (no posting, drawer layout). */
(function (root, factory) {
  const api = factory(root.A2ZSlackCore);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.A2ZSlackPanel = api;
})(typeof self !== "undefined" ? self : this, function (Core) {
  "use strict";

  const CSS = `
.sx-link{display:inline-flex;align-items:center;gap:4px;margin-top:6px;padding:3px 9px;border:1px solid var(--border,#ddd);border-radius:var(--radius,3px);background:var(--card,#fff);color:var(--ink,#1c1d1f);font:600 11px Inter,system-ui,sans-serif;cursor:pointer}
.sx-link:hover,.sx-link:focus-visible{border-color:var(--orange,#e8622c);color:var(--orange-dark,#c94f1f)}
.sx-root{position:fixed;top:0;right:0;bottom:0;width:min(440px,100vw);z-index:900;background:var(--card,#fff);color:var(--ink,#1c1d1f);border-left:1px solid var(--border,#ddd);box-shadow:-8px 0 28px rgba(0,0,0,.22);display:flex;flex-direction:column;font:13px/1.4 Inter,system-ui,sans-serif}
.sx-root[hidden]{display:none}
body.dark-mode .sx-root{background:#26292c;color:#e6e7e8;border-color:#484d52}
.sx-banner{background:var(--gold-tint,#f5e9c4);color:#1c1d1f;font-size:11.5px;padding:6px 12px;border-bottom:1px solid var(--border,#ddd)}
.sx-head{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px 4px}
.sx-head h2{margin:0;font-size:15px}
.sx-job{padding:0 12px 8px;font-size:12px;color:var(--ink-soft,#4a4b4d);border-bottom:1px solid var(--border,#ddd);overflow-wrap:anywhere}
body.dark-mode .sx-job{color:#b8bcc0}
.sx-scroll{overflow:auto;padding:10px 12px 18px;display:flex;flex-direction:column;gap:10px;min-height:0;flex:1}
.sx-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.sx-label{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--grey-dark,#7d7f82)}
.sx-chip{display:inline-flex;align-items:center;gap:2px;background:var(--orange-tint-soft,#fdf0e9);color:#1c1d1f;border:1px solid var(--border,#ddd);border-radius:999px;padding:1px 2px 1px 9px;font-size:11.5px}
.sx-chip button{border:0;background:none;cursor:pointer;color:#4a4b4d;font-size:15px;line-height:1;padding:2px 6px;border-radius:50%;min-width:24px;min-height:24px}
.sx-btn{font:600 12px Inter,system-ui,sans-serif;padding:6px 10px;border:1px solid var(--grey,#9ea0a3);border-radius:6px;background:var(--card,#fff);color:var(--ink,#1c1d1f);cursor:pointer;min-height:32px}
body.dark-mode .sx-btn{background:#33373b;color:#e6e7e8}
.sx-btn.sx-primary{background:var(--orange,#e8622c);border-color:var(--orange-dark,#c94f1f);color:#fff}
.sx-btn:disabled{opacity:.55;cursor:not-allowed}
.sx-btn[hidden]{display:none}
.sx-in,.sx-select{font:inherit;color:inherit;background:var(--card,#fff);border:1px solid var(--grey,#9ea0a3);border-radius:6px;padding:6px 8px;min-width:0;min-height:32px}
body.dark-mode .sx-in,body.dark-mode .sx-select{background:#33373b}
.sx-in{flex:1 1 120px}.sx-select{width:100%}
.sx-status{font-size:12px;border-radius:6px;padding:8px 10px;background:var(--stripe,#f0f0ee);color:#1c1d1f}
.sx-status.sx-bad{background:#f8dcd8;border-left:3px solid var(--danger,#c0392b)}
.sx-status.sx-warn{background:var(--gold-tint-soft,#faf3df);border-left:3px solid var(--gold,#c9a227)}
.sx-status.sx-good{background:#dff1e3;border-left:3px solid #2e8b57}
.sx-status[hidden]{display:none}
.sx-status .sx-btn{margin-left:6px}
.sx-msgs{display:flex;flex-direction:column;gap:8px;max-height:46vh;overflow:auto;border:1px solid var(--border,#ddd);border-radius:6px;padding:8px;background:var(--bg,#e9ebed)}
body.dark-mode .sx-msgs{background:#1d1f21}
.sx-msg{background:var(--card,#fff);border:1px solid var(--border,#ddd);border-radius:6px;padding:6px 9px}
body.dark-mode .sx-msg{background:#2d3033}
.sx-msg.sx-root-msg{border-left:3px solid var(--orange,#e8622c)}
.sx-meta{font-size:11px;color:var(--grey-dark,#7d7f82);display:flex;gap:6px;flex-wrap:wrap}
.sx-meta b{color:inherit;font-weight:700}
.sx-txt{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:2px}
.sx-gone{font-style:italic;color:var(--grey-dark,#7d7f82)}
.sx-why,.sx-note{font-size:11.5px;color:var(--ink-soft,#4a4b4d)}
body.dark-mode .sx-why,body.dark-mode .sx-note{color:#b8bcc0}
.sx-confirm{border:1px solid var(--gold,#c9a227);background:var(--gold-tint-soft,#faf3df);color:#1c1d1f;border-radius:6px;padding:8px 10px;font-size:12px}
.sx-text{font:inherit;color:inherit;background:var(--card,#fff);border:1px solid var(--grey,#9ea0a3);border-radius:6px;padding:6px 8px;width:100%;min-height:64px;resize:vertical}
body.dark-mode .sx-text{background:#33373b}
.sx-text:focus-visible{outline:2px solid var(--orange,#e8622c);outline-offset:2px}
.sx-empty{color:var(--grey-dark,#7d7f82);text-align:center;padding:14px 6px}
.sx-btn:focus-visible,.sx-in:focus-visible,.sx-select:focus-visible,.sx-msgs:focus-visible,.sx-root h2:focus-visible,.sx-chip button:focus-visible{outline:2px solid var(--orange,#e8622c);outline-offset:2px}
@media (max-width:720px){.sx-root{width:100vw;border-left:0}.sx-msgs{max-height:42vh}}
`;

  const SCENARIOS = [["normal", "Normal"], ["slow", "Slow loading"], ["none", "No results"], ["error", "Error (once)"], ["limited", "Permission-limited"], ["partial", "Partial (scan limit)"], ["expired", "Access expired"], ["ratelimited", "Rate limited (once)"]];
  const LS_KEY = "a2z.dispatchSlackSandbox.v1";

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v; else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : v);
    }
    kids.flat().forEach(c => c != null && el.append(c.nodeType ? c : document.createTextNode(String(c))));
    return el;
  }
  const isAbort = e => e && e.name === "AbortError";
  const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
  function loadStore() { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; } }
  function saveStore(s) { try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (e) { /* sandbox only */ } }

  /**
   * createPanel({ adapter, isNarrow, openUrl })
   *  -> { el, openJob(job, opener), close(), getState(id), currentJobId() }
   * job = { id, name, address, projectName, client, companyName }
   */
  function createPanel(options) {
    const adapter = options.adapter;
    const sandbox = adapter.kind === "fixture"; // synthetic data: banner, scenario menu and SIMULATED labels
    const jobs = new Map();
    const store = loadStore(); // { [jobId]: { aliases, removed, decisions } }  (search terms and include/exclude only)
    let cur = null, opener = null, isOpen = false;
    if (!document.getElementById("sx-style")) document.head.append(h("style", { id: "sx-style", text: CSS }));
    const narrow = () => !!(options.isNarrow && options.isNarrow());

    const ui = {};
    ui.title = h("h2", { id: "sx-title", tabindex: "-1" }, "Slack conversations");
    ui.close = h("button", { type: "button", class: "sx-btn", "aria-label": "Close Slack conversations", onclick: () => close(true) }, "Close ✕");
    ui.sim = h("select", { class: "sx-select", id: "sx-sim", style: "width:auto", "aria-label": "Simulate a Slack condition (sandbox only)", onchange: e => adapter.setScenario && adapter.setScenario(e.target.value) }, SCENARIOS.map(([v, l]) => h("option", { value: v }, l)));
    ui.jobLine = h("div", { class: "sx-job" });
    ui.chips = h("div", { class: "sx-row", role: "list", "aria-label": "Search terms" });
    ui.alias = h("input", { class: "sx-in", type: "text", maxlength: "80", "aria-label": "Add a search term or alias", placeholder: "Add alias or nickname", onkeydown: e => { if (e.key === "Enter") { e.preventDefault(); addAlias(); } } });
    ui.add = h("button", { type: "button", class: "sx-btn", onclick: () => addAlias() }, "Add");
    ui.search = h("button", { type: "button", class: "sx-btn sx-primary", onclick: () => runSearch(true) }, "Search");
    ui.refresh = h("button", { type: "button", class: "sx-btn", onclick: () => runSearch(true) }, "Refresh");
    ui.status = h("div", { class: "sx-status", role: "status", "aria-live": "polite", hidden: true });
    ui.select = h("select", { class: "sx-select", id: "sx-thread", "aria-label": "Slack thread", onchange: e => selectThread(e.target.value) });
    ui.more = h("button", { type: "button", class: "sx-btn", hidden: true, onclick: () => runSearch(false) }, "Load more results");
    ui.why = h("div", { class: "sx-why" });
    ui.decide = h("div", { class: "sx-row" });
    ui.open = h("button", { type: "button", class: "sx-btn", onclick: () => openInSlack() }, "Open in Slack ↗");
    ui.msgs = h("div", { class: "sx-msgs", role: "log", "aria-label": "Thread messages", tabindex: "0" });
    ui.reply = h("textarea", { class: "sx-text", id: "sx-reply", maxlength: "3000", "aria-label": "Reply in this Slack thread", placeholder: sandbox ? "Reply (simulated, not sent to Slack)" : "Reply in this thread", oninput: e => { if (cur && cur.selectedKey) cur.drafts[cur.selectedKey] = e.target.value; }, onkeydown: e => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); askSend(); } } });
    ui.send = h("button", { type: "button", class: "sx-btn sx-primary", onclick: () => askSend() }, sandbox ? "Send (simulated)" : "Reply in Slack");
    ui.sendNote = h("div", { class: "sx-note", role: "status", "aria-live": "polite" });
    ui.confirm = h("div", { class: "sx-confirm", role: "alertdialog", "aria-label": "Confirm reply", hidden: true });
    ui.replyBox = h("div", { hidden: !adapter.canReply }, h("label", { class: "sx-label", for: "sx-reply" }, "Reply"), ui.reply, h("div", { class: "sx-row", style: "margin-top:6px" }, ui.send), ui.confirm, ui.sendNote);
    ui.moreMsgs = h("button", { type: "button", class: "sx-btn", hidden: true, onclick: () => loadMoreReplies() }, "Load more replies");
    const el = h("section", { class: "sx-root", role: "dialog", "aria-labelledby": "sx-title", hidden: true },
      sandbox ? h("div", { class: "sx-banner" }, h("b", {}, "SANDBOX"), " · synthetic people, messages and links. Nothing is read from or sent to Slack; replies are simulated.") : null,
      h("div", { class: "sx-head" }, ui.title, ui.close),
      ui.jobLine,
      h("div", { class: "sx-scroll" },
        sandbox ? h("div", { class: "sx-row" }, h("label", { class: "sx-label", for: "sx-sim" }, "Simulate"), ui.sim) : null,
        h("div", {}, h("div", { class: "sx-label" }, "Search terms"), ui.chips, h("div", { class: "sx-row", style: "margin-top:6px" }, ui.alias, ui.add, ui.search, ui.refresh)),
        ui.status,
        h("div", {}, h("label", { class: "sx-label", for: "sx-thread" }, "Thread"), ui.select, h("div", { class: "sx-row", style: "margin-top:6px" }, ui.more)),
        h("div", { class: "sx-row" }, ui.open, ui.decide), ui.why,
        ui.msgs, ui.moreMsgs, ui.replyBox));
    el.addEventListener("keydown", e => {
      if (e.key === "Escape") { e.stopPropagation(); close(true); return; }
      if (e.key === "Tab" && narrow()) { // full-screen sheet on phones: keep Tab inside it
        const f = [...el.querySelectorAll("button:not([disabled]):not([hidden]),input,select,[tabindex='0']")].filter(x => x.offsetParent !== null);
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    document.body.append(el);

    // ---- per-job state ----
    const persist = s => { store[s.job.id] = { aliases: s.aliases, removed: [...s.removed], decisions: s.decisions }; saveStore(store); };
    function stateFor(job) {
      let s = jobs.get(job.id);
      if (!s) {
        const saved = store[job.id] || {};
        s = { job, aliases: saved.aliases || [], removed: new Set(saved.removed || []), decisions: saved.decisions || {}, raw: [], nextCursor: null, complete: false, restricted: [], notices: [], phase: "idle", searched: false, selectedKey: null, thread: null, searchCtl: null, threadCtl: null, searchSeq: 0, threadSeq: 0, searchedAt: "", drafts: {}, pendingReq: {}, sending: false };
        jobs.set(job.id, s);
      } else s.job = job;
      return s;
    }
    const termsOf = s => Core.buildTerms(s.job, s.aliases).filter(t => !s.removed.has(Core.termKey(t)));
    const ranked = s => Core.dedupeAndRank(s.raw, termsOf(s), s.decisions);
    const abortAll = s => { s.searchSeq++; s.threadSeq++; if (s.searchCtl) s.searchCtl.abort(); if (s.threadCtl) s.threadCtl.abort(); };
    // A response applies only if it belongs to the request that is still current for this job.
    const fresh = (s, kind, seq, ctl) => !ctl.signal.aborted && s[kind + "Seq"] === seq;

    function notify(text, kind, action) {
      ui.status.hidden = !text; ui.status.className = "sx-status" + (kind ? " sx-" + kind : "");
      ui.status.textContent = text || "";
      if (action) ui.status.append(h("button", { type: "button", class: "sx-btn", onclick: action.fn }, action.label));
    }

    // ---- rendering ----
    function renderAll() {
      if (!cur) return;
      const j = cur.job;
      ui.jobLine.replaceChildren(h("b", {}, j.address || j.name || "Job"), h("br"), `Job ${String(j.id).slice(-8)}`, j.client ? " · " + j.client : "");
      renderChips(); renderSelect(); renderThread();
    }
    function renderChips() {
      ui.chips.replaceChildren(...termsOf(cur).map(t => h("span", { class: "sx-chip", role: "listitem" }, `${t.label}: ${Core.excerpt(t.value, 34)}`,
        h("button", { type: "button", "aria-label": `Remove search term ${t.value}`, onclick: () => { if (t.kind === "alias") cur.aliases = cur.aliases.filter(a => a !== t.value); else cur.removed.add(Core.termKey(t)); persist(cur); renderChips(); notify("Search terms changed. Press Search to apply.", ""); } }, "×"))));
    }
    function addAlias() {
      const v = ui.alias.value.trim(); if (!v || !cur) return;
      if (!cur.aliases.includes(v)) cur.aliases.push(v);
      ui.alias.value = ""; persist(cur); renderChips(); notify("Search term added. Press Search to use it.", "");
    }
    function renderSelect() {
      const rows = ranked(cur), live = rows.filter(r => r.decision !== "exclude");
      const multiWs = new Set(rows.map(r => r.thread.workspace)).size > 1; // name the workspace only when it is ambiguous
      const mk = r => {
        const t = r.thread;
        const o = h("option", { value: r.key }, `${multiWs ? (t.workspaceName || t.workspace) + " › " : ""}#${t.channelName} · ${Core.excerpt(t.root.deleted ? "(deleted post)" : t.root.text, 46)} · ${Core.fmtDate(t.root.ts)} · ${plural(t.replyCount, "reply", "replies")}`);
        if (r.key === cur.selectedKey) o.selected = true;
        return o;
      };
      const groups = [
        ["Strong matches", rows.filter(r => r.decision !== "exclude" && (r.decision === "include" || r.level === "strong"))],
        ["Ambiguous: review before trusting", rows.filter(r => r.decision !== "exclude" && r.decision !== "include" && r.level === "uncertain")],
        ["Excluded by you", rows.filter(r => r.decision === "exclude")]];
      const kids = [h("option", { value: "" }, !rows.length ? (cur.phase === "loading" ? "Searching…" : cur.searched ? "No conversations found" : "Press Search") : `Select a thread (${live.length})`)];
      groups.forEach(([label, list]) => list.length && kids.push(h("optgroup", { label }, list.map(mk))));
      ui.select.replaceChildren(...kids);
      ui.select.value = rows.some(r => r.key === cur.selectedKey) ? cur.selectedKey : "";
      ui.more.hidden = !cur.nextCursor || cur.phase === "loading";
      ui.search.disabled = ui.refresh.disabled = cur.phase === "loading";
    }
    const currentRow = () => (cur && cur.selectedKey ? ranked(cur).find(r => r.key === cur.selectedKey) : null);
    function renderThread() {
      const s = cur, row = currentRow();
      ui.decide.replaceChildren(); ui.why.textContent = "";
      ui.moreMsgs.hidden = true; ui.open.hidden = !row;
      ui.replyBox.hidden = !adapter.canReply || !row; ui.confirm.hidden = true;
      ui.reply.disabled = ui.send.disabled = true;
      if (!row) { ui.reply.value = ""; ui.msgs.replaceChildren(h("div", { class: "sx-empty" }, s.searched ? "Choose a thread above to read it here." : "Search to find Slack conversations about this job.")); return; }
      const reasons = row.reasons.join(" · ");
      ui.why.textContent = (row.level === "strong" ? "Strong match" : "Ambiguous match, not bound to this job") + (row.where.includes("reply") && !row.where.includes("post") ? " (found in a reply; showing its parent thread)" : "") + (reasons ? " · " + reasons : "") + (row.decision ? ` · you chose to ${row.decision}` : "");
      const dec = d => { if (d) s.decisions[row.key] = d; else delete s.decisions[row.key]; persist(s); renderSelect(); renderThread(); };
      if (row.decision === "exclude") ui.decide.append(h("button", { type: "button", class: "sx-btn", onclick: () => dec(null) }, "Restore"));
      else {
        if (row.level === "uncertain" && row.decision !== "include") ui.decide.append(h("button", { type: "button", class: "sx-btn", onclick: () => dec("include") }, "Include for this job"));
        ui.decide.append(h("button", { type: "button", class: "sx-btn", onclick: () => dec("exclude") }, "Exclude"));
      }
      ui.open.title = row.thread.synthetic ? "Synthetic link: does not open Slack" : "Open this conversation in Slack";
      const t = s.thread && s.thread.key === row.key ? s.thread : null;
      if (!t || t.loading) ui.msgs.replaceChildren(h("div", { class: "sx-empty" }, t && t.error ? "Could not load this thread." : "Loading thread…"));
      else {
        ui.msgs.replaceChildren(...[t.root, ...t.replies].filter(Boolean).map((m, i) => msgEl(m, i === 0)));
        ui.moreMsgs.hidden = !t.next; ui.moreMsgs.textContent = `Load more replies (${Math.max(0, t.replyCount - t.replies.length)} remaining)`;
        ui.reply.disabled = ui.send.disabled = !!cur.sending;
      }
      if (document.activeElement !== ui.reply) ui.reply.value = s.drafts[row.key] || "";
      ui.sendNote.textContent = s.sendNote || "";
    }
    function msgEl(m, isRoot) {
      const body = m.deleted ? h("div", { class: "sx-txt sx-gone" }, isRoot ? "The original post was deleted. Replies remain." : "This message was deleted.") : h("div", { class: "sx-txt" }, m.text);
      return h("div", { class: "sx-msg" + (isRoot ? " sx-root-msg" : "") },
        h("div", { class: "sx-meta" }, h("b", {}, m.user || "Unknown"), h("span", {}, Core.fmtTs(m.ts)), isRoot ? h("span", {}, "· original post") : null, m.edited && !m.deleted ? h("span", {}, "(edited)") : null, m.simulated ? h("span", {}, "· SIMULATED, not sent to Slack") : null, m.viaDispatch ? h("span", {}, "· posted from Dispatch") : null), body);
    }
    function openInSlack() {
      const row = currentRow(); if (!row) return;
      const url = row.thread.permalink;
      if (Core.isSyntheticUrl(url)) return notify("Synthetic Slack link. Nothing opened: the sandbox never navigates to Slack.", "warn");
      const safe = Core.safeSlackUrl(url);
      if (!safe) return notify("This link is not an allowed Slack address and was not opened.", "bad");
      (options.openUrl || (u => window.open(u, "_blank", "noopener,noreferrer")))(safe);
    }

    // ---- actions ----
    function summaryLine(s) {
      const bits = [s.complete ? "Search finished across the sources you can see." : "Results may be incomplete: this is not an exhaustive search."];
      if (s.restricted.length) bits.push(`${plural(s.restricted.length, "source", "sources")} you can't access ${s.restricted.length === 1 ? "was" : "were"} not searched (${s.restricted.map(r => r.name).join("; ")}).`);
      s.notices.forEach(n => bits.push(n));
      return bits.join(" ");
    }
    async function runSearch(reset) {
      const s = cur; if (!s) return;
      if (s.searchCtl) s.searchCtl.abort();
      const ctl = new AbortController(), seq = ++s.searchSeq; s.searchCtl = ctl;
      if (reset) { s.raw = []; s.nextCursor = null; s.complete = false; s.restricted = []; s.notices = []; }
      s.phase = "loading"; s.searched = true;
      if (s === cur) { notify(sandbox ? "Searching Slack (synthetic data)…" : "Searching Slack…", ""); renderSelect(); }
      try {
        const res = await adapter.search({ job: s.job, terms: termsOf(s), cursor: reset ? null : s.nextCursor, signal: ctl.signal });
        if (!fresh(s, "search", seq, ctl)) return; // stale: job changed or a newer search started
        s.raw = s.raw.concat(res.threads); s.nextCursor = res.nextCursor; s.complete = !!res.complete;
        s.restricted = res.restricted || []; s.notices = res.notices || []; s.phase = "ok"; s.searchedAt = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
        if (s !== cur) return;
        const rows = ranked(s).filter(r => r.decision !== "exclude"), strong = rows.filter(r => r.level === "strong" || r.decision === "include"), amb = rows.length - strong.length;
        if (!rows.length) notify((s.complete ? "No conversations found for this job. " : "No conversations found yet. ") + summaryLine(s), s.complete ? "" : "warn");
        else notify(`${plural(rows.length, "conversation", "conversations")} found${amb ? ` (${amb} ambiguous, not bound to this job)` : ""}. ` + summaryLine(s), s.complete ? "good" : "warn");
        renderSelect(); renderThread();
      } catch (e) {
        if (isAbort(e) || !fresh(s, "search", seq, ctl)) return;
        s.phase = "error";
        if (s === cur) { renderSelect(); showError(e, () => runSearch(reset)); }
      }
    }
    function showError(e, retry) {
      if (e.code === "not_configured" || e.code === "missing_scope") return notify(e.message || "Slack is not set up for Dispatch.", "bad");
      if (e.code === "cannot_reply") return notify(e.message, "bad");
      if (e.code === "token_expired" && !adapter.reconnect) return notify("Slack access expired or was revoked. Ask an admin to renew the Slack connection.", "bad", { label: "Retry", fn: retry });
      if (e.code === "token_expired") return notify("Slack access expired. Reconnect to keep searching. (Simulated: reconnecting does nothing real.)", "bad", { label: "Reconnect (simulated)", fn: () => { adapter.reconnect(); if (sandbox) ui.sim.value = adapter.getScenario(); retry(); } });
      if (e.code === "job_not_permitted") return notify(e.message, "bad");
      if (e.code === "ratelimited") {
        const btn = h("button", { type: "button", class: "sx-btn", disabled: true }, "Retry");
        ui.status.hidden = false; ui.status.className = "sx-status sx-warn"; ui.status.textContent = "Slack is rate limiting requests. ";
        let left = e.retryAfterSec || 5; const label = () => { btn.textContent = left > 0 ? `Retry in ${left}s` : "Retry"; };
        label(); ui.status.append(btn);
        const timer = setInterval(() => { left--; label(); if (left <= 0) { clearInterval(timer); btn.disabled = false; } if (!btn.isConnected) clearInterval(timer); }, 1000);
        btn.addEventListener("click", () => { clearInterval(timer); retry(); });
        return;
      }
      notify((e.message || "Something went wrong.") + " Nothing was changed.", "bad", { label: "Retry", fn: retry });
    }
    async function selectThread(key) {
      const s = cur; if (!s) return;
      if (s.threadCtl) s.threadCtl.abort();
      const seq = ++s.threadSeq;
      s.selectedKey = key || null; s.thread = null;
      if (!key) return renderThread();
      const row = ranked(s).find(r => r.key === key); if (!row) return renderThread();
      const ctl = new AbortController(); s.threadCtl = ctl;
      s.thread = { key, loading: true, root: null, replies: [], next: null, replyCount: row.thread.replyCount };
      renderThread();
      try {
        const res = await adapter.loadThread({ workspace: row.thread.workspace, channelId: row.thread.channelId, ts: row.thread.root.ts, signal: ctl.signal });
        if (!fresh(s, "thread", seq, ctl) || s.selectedKey !== key) return;
        s.thread = { key, loading: false, root: res.root, replies: res.replies.slice().sort((a, b) => Core.cmpTs(a.ts, b.ts)), next: res.nextCursor, replyCount: res.replyCount };
        if (s === cur) renderThread();
      } catch (e) {
        if (isAbort(e) || !fresh(s, "thread", seq, ctl)) return;
        s.thread = { key, loading: false, error: e, root: null, replies: [], next: null, replyCount: 0 };
        if (s === cur) { renderThread(); showError(e, () => selectThread(key)); }
      }
    }
    async function loadMoreReplies() {
      const s = cur, t = s && s.thread, row = currentRow(); if (!t || !t.next || !row) return;
      const key = s.selectedKey;
      if (s.threadCtl) s.threadCtl.abort();
      const ctl = new AbortController(), seq = ++s.threadSeq; s.threadCtl = ctl;
      try {
        const res = await adapter.loadThread({ workspace: row.thread.workspace, channelId: row.thread.channelId, ts: row.thread.root.ts, cursor: t.next, signal: ctl.signal });
        if (!fresh(s, "thread", seq, ctl) || s.selectedKey !== key || s.thread !== t) return;
        const seen = new Set(t.replies.map(r => r.ts));
        t.replies = t.replies.concat(res.replies.filter(r => !seen.has(r.ts))).sort((a, b) => Core.cmpTs(a.ts, b.ts));
        t.next = res.nextCursor; t.replyCount = res.replyCount;
        if (s === cur) renderThread();
      } catch (e) { if (!isAbort(e) && fresh(s, "thread", seq, ctl) && s === cur) showError(e, () => loadMoreReplies()); }
    }

    const uuid = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : "r" + Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/[^A-Za-z0-9_-]/g, "");
    function askSend() {
      const s = cur, t = s && s.thread, row = currentRow(), text = ui.reply.value.trim();
      if (!adapter.canReply || !t || t.loading || !t.root || !row || t.key !== s.selectedKey || s.sending) return;
      if (!text) { s.sendNote = "Write a reply first."; ui.sendNote.textContent = s.sendNote; return; }
      s.sendNote = ""; ui.sendNote.textContent = "";
      const who = options.viewerName ? options.viewerName() : "";
      const where = `#${row.thread.channelName}`;
      ui.confirm.replaceChildren(
        h("div", {}, sandbox ? `Simulated: add this reply to the thread in ${where}? Nothing is sent to Slack.` : `Post this reply in the Slack thread in ${where}? It will read “${who || "Your name"} replied via Dispatch” and everyone in the channel can see it.`),
        h("div", { class: "sx-row", style: "margin-top:6px" },
          h("button", { type: "button", class: "sx-btn sx-primary", id: "sx-confirm-send", onclick: () => { ui.confirm.hidden = true; doSend(); } }, sandbox ? "Add simulated reply" : "Post to Slack"),
          h("button", { type: "button", class: "sx-btn", onclick: () => { ui.confirm.hidden = true; ui.reply.focus(); } }, "Cancel")));
      ui.confirm.hidden = false; ui.confirm.querySelector("#sx-confirm-send").focus();
    }
    async function doSend() {
      const s = cur, t = s && s.thread, row = currentRow(), key = s && s.selectedKey, text = ui.reply.value.trim();
      if (!t || !row || !text || s.sending || t.key !== key) return;
      // Target is captured now: switching job or thread while sending must not redirect or duplicate this post.
      const target = { jobId: s.job.id, workspace: row.thread.workspace, channelId: row.thread.channelId, threadTs: row.thread.root.ts };
      const req = (s.pendingReq[key] ||= { id: uuid(), text });
      if (req.text !== text) { req.id = uuid(); req.text = text; } // a retry of the same text reuses its id (the server de-duplicates)
      s.sending = true; ui.send.disabled = ui.reply.disabled = true; s.sendNote = "Posting…"; ui.sendNote.textContent = s.sendNote;
      try {
        const res = await adapter.postReply({ ...target, text, requestId: req.id });
        s.sending = false; delete s.pendingReq[key]; delete s.drafts[key];
        if (s.thread === t && !t.replies.some(r => r.ts === res.message.ts)) { t.replies.push(res.message); t.replyCount += 1; }
        s.sendNote = sandbox ? "Simulated reply added locally. Nothing was sent to Slack." : (res.replayed ? "That reply was already posted." : "Posted to Slack.");
        if (s === cur && s.selectedKey === key) { ui.reply.value = ""; renderThread(); ui.msgs.scrollTop = ui.msgs.scrollHeight; }
      } catch (e) {
        s.sending = false; s.sendNote = "Not posted.";
        if (s === cur && s.selectedKey === key) { renderThread(); showError(e, () => doSend()); }
      }
    }

    function openJob(job, openerEl) {
      opener = openerEl || opener;
      if (cur && cur.job.id !== job.id) { // another job: cancel the old job's requests, keep its state
        abortAll(cur); if (cur.phase === "loading") { cur.phase = "idle"; if (!cur.raw.length) cur.searched = false; }
      }
      const same = cur && cur.job.id === job.id;
      cur = stateFor(job);
      isOpen = true; el.hidden = false;
      if (sandbox) ui.sim.value = adapter.getScenario();
      if (!same) notify("", "");
      renderAll();
      if (!cur.searched) runSearch(true);
      else if (cur.searchedAt) notify(`Showing results from ${cur.searchedAt}. Press Refresh to search again.`, "");
      ui.title.focus();
    }
    function close(restoreFocus) {
      if (!isOpen) return;
      if (cur) { abortAll(cur); if (cur.phase === "loading") { cur.phase = "idle"; if (!cur.raw.length) cur.searched = false; } }
      isOpen = false; el.hidden = true;
      if (restoreFocus) { // the row button was rebuilt by polling: find its replacement
        const id = cur && cur.job.id;
        const target = (opener && opener.isConnected && opener) || (id && [...document.querySelectorAll("[data-slack-job]")].find(b => b.dataset.slackJob === id));
        if (target) target.focus();
      }
    }
    return { el, openJob, close, isOpen: () => isOpen, getState: id => jobs.get(id), currentJobId: () => (cur ? cur.job.id : null), ui, _store: store };
  }

  return { createPanel, SCENARIOS, LS_KEY };
});
