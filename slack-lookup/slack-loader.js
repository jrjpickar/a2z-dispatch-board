/* Slack conversation lookup: browser entry point. Shipped with the board (public/slack-lookup/).
 * - createHttpAdapter(): talks only to the board's own /api/slack-lookup (server holds every Slack secret).
 * - install(): per-job row button hook (window.A2ZSlack.jobButton), click handling, lazy panel.
 * - On a normal board page it asks the server whether lookup is enabled for this user; if not, nothing is added.
 *   The local sandbox calls install() itself with a fixture adapter and sets window.__A2Z_SLACK_MANUAL. */
(function () {
  "use strict";
  if (window.A2ZSlackLoader) return;
  const URL_API = "/api/slack-lookup";
  const esc = s => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  function apiError(res, body) {
    const gateway = res.status === 502 || res.status === 503 || res.status === 504;
    const e = new Error(body && body.error ? body.error : gateway ? "The board server did not answer in time. Try again." : `Slack lookup failed (HTTP ${res.status}).`);
    e.code = (body && body.code) || (res.status === 404 ? "thread_not_found" : res.status === 429 ? "ratelimited" : "server_error");
    if (body && body.retryAfterSec) e.retryAfterSec = body.retryAfterSec;
    return e;
  }
  /** Same adapter shape as the sandbox fixtures (search / loadThread / postReply), over the server API. */
  function createHttpAdapter(opts) {
    const f = (opts && opts.fetch) || ((...a) => window.fetch(...a));
    async function post(payload, signal) {
      const res = await f(URL_API, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload), signal });
      let body = null; try { body = await res.json(); } catch (e) { /* non-JSON error page */ }
      if (!res.ok) throw apiError(res, body);
      return body;
    }
    return {
      kind: "http", canReply: !!(opts && opts.canReply), postsAs: opts && opts.postsAs,
      search: ({ job, terms, cursor, signal }) => post({ op: "search", jobId: job.id, terms: terms.map(t => ({ kind: t.kind, value: t.value })), cursor: cursor || undefined }, signal),
      loadThread: ({ job, channelId, ts, cursor, signal }) => post({ op: "thread", jobId: job && job.id || "-", channelId, ts, cursor: cursor || undefined }, signal),
      postReply: ({ jobId, channelId, threadTs, text, requestId, signal }) => post({ op: "reply", jobId, channelId, threadTs, text, requestId }, signal),
    };
  }

  /** Admin-only stand-in when the server has lookup switched off: every call explains why. */
  function createOffAdapter(message) {
    const fail = () => { const e = new Error(message); e.code = "not_configured"; return Promise.reject(e); };
    return { kind: "http", canReply: false, search: fail, loadThread: fail, postReply: fail };
  }
  const registry = new Map();
  let panel = null, api = null;
  function install({ adapter, viewerName, isNarrow }) {
    const Panel = window.A2ZSlackPanel;
    const getPanel = () => panel || (panel = Panel.createPanel({ adapter, viewerName, isNarrow: isNarrow || (() => window.matchMedia("(max-width:720px)").matches) }));
    api = window.A2ZSlack = {
      adapter, registry, getPanel,
      /** Called by index.html for every job row; a pure string, safe on every render. */
      jobButton(job) {
        const id = String(job && job.id || "");
        if (!id) return "";
        const c = job.contact || {};
        registry.set(id, { id, name: job.name || "", address: job.name || "", client: c.name || job.clientName || "", companyName: c.companyName || job.companyName || "" });
        return `<button type="button" class="sx-link" data-slack-job="${esc(id)}" aria-haspopup="dialog" aria-label="Slack conversations for ${esc(job.name || "this job")}" title="Find Slack conversations about this job">💬 Slack conversations</button>`;
      },
    };
    document.addEventListener("click", e => {
      const b = e.target.closest && e.target.closest(".sx-link[data-slack-job]");
      if (!b) return;
      e.preventDefault();
      const job = registry.get(b.dataset.slackJob);
      if (job) getPanel().openJob(job, b);
    });
    return api;
  }
  function loadScript(src) {
    return new Promise((ok, no) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => no(new Error("load " + src)); document.head.append(s); });
  }
  async function boot() {
    if (window.__A2Z_SLACK_MANUAL || window.A2ZSlack) return;
    try {
      const res = await window.fetch(URL_API + "?status=1", { headers: { Accept: "application/json" } });
      if (!res.ok) return;
      const st = await res.json();
      if (!st.enabled && !(st.setupHint && st.reason)) return; // off for this profile: add nothing. Admins get a greyed button that says why.
      if (!window.A2ZSlackCore) await loadScript("/slack-lookup/slack-core.js");
      if (!window.A2ZSlackPanel) await loadScript("/slack-lookup/slack-panel.js");
      const adapter = st.enabled ? createHttpAdapter({ canReply: !!st.canReply, postsAs: st.postsAs }) : createOffAdapter("Slack conversations are not set up on this deploy yet: " + st.reason);
      install({ adapter, viewerName: () => st.viewerName || "" });
      // Rows already on screen were drawn before the hook existed: draw once more unless someone is typing in the table.
      if (typeof window.render === "function" && !(document.activeElement && document.activeElement.closest && document.activeElement.closest("#jobsBody"))) window.render();
    } catch (e) { /* lookup is optional: the board works without it */ }
  }
  window.A2ZSlackLoader = { createHttpAdapter, install, boot };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
